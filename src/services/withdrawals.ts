// src/services/withdrawals.ts
// Service abstraction layer — refunds (user-facing "withdraw" flow).
//
// THE ELIGIBLE-BALANCE RULE (per product decision): a user's single
// wallet balance is not literally split into separate "buckets" in
// storage, instead, eligibility is computed from the ledger:
//   - only 'funding' credits count toward the refundable total
//   - 'cashback' credits do NOT, cashback is spend-only, forever
//   - 'referral_bonus' credits do NOT either, referral bonus is also
//     spend-only: it can be used for purchases but never refunded
//   - Every debit (purchase, reseller_upgrade, existing refund)
//     reduces the refundable total, in the order it actually
//     happened, so we're never letting someone refund money that's
//     already been spent, including spending cashback or referral
//     bonus that "shares the pool" with the wallet.
//
// The simplest CORRECT way to compute this without a second balance
// column (which would need to be kept in perfect lockstep with every
// future feature that touches the wallet) is: refundable amount =
// min(current wallet balance, sum of funding credits minus sum of
// all debits and prior refunds). This treats cashback and referral
// bonus as the last money spent, conceptually, which matches "you
// can spend them, but you can't refund them": if they're sitting
// unspent, they simply don't count toward what's refundable, and if
// they've been spent already, they're already gone from everyone's
// math.
//
// AMBASSADOR PAYOUTS (added 2026-12, see src/services/ambassador.ts):
// approved ambassadors can withdraw their commission/tier-bonus
// earnings as real cash through the SAME request -> admin approve/
// reject -> mark-paid flow, via requestAmbassadorWithdrawal(). It
// reuses every check below (PIN, minimum, funding-source guardrail,
// fee, immediate hold-debit) with two differences:
//
//   1. The eligible amount comes from getAmbassadorWithdrawableBalance
//      (the ambassador pool) instead of the funded-wallet balance, and
//      the pool is gated on approved + can_withdraw.
//   2. The debit is tagged 'ambassador_payout' with reference prefix
//      ZPAMBWD- (schema-independent) plus source_type =
//      'ambassador_earnings' on the withdrawals row when that column
//      exists. Because getWithdrawableBalance subtracts ONLY
//      non-ambassador debits (see AMBASSADOR DEBIT EXCLUSION below),
//      the hold-debit comes out of the ambassador pool SPECIFICALLY —
//      a payout never silently eats into the user's refundable
//      deposits, and no naira is counted or debited in both pools.
//
// AMBASSADOR DEBIT EXCLUSION: the funded pool subtracts every
// completed debit EXCEPT debits that belong to another pool (foreign
// debits). The exclusion is keyed on the ledger TYPE ('ambassador_payout',
// 'a2c_credit', 'rewards_withdrawal' debits), which is exact and - via
// pool_wallet_rollup (migrations/2026-12-pools.sql) - survives the
// wallet_tx retention job archiving old ledger rows. (It used to be
// computed from the withdrawals table itself, joined on the ZPAMBWD-
// reference; that broke once withdrawals rows could be cleaned up, so
// the type + rollup form below is the consolidated version. No pool
// math reads the withdrawals TABLE at all any more, which is what makes
// the withdrawals retention job safe.)
//
// A2C WALLETS (added 2026-12, see airtimeToCashService.ts): airtime
// conversions credit type 'a2c_credit' - a pool of their own, never
// part of the funded-deposit math. From /dashboard/services/airtime-to-cash
// or /wallet a user can:
//   (a) withdraw it as cash via requestA2cWithdrawal() - same
//       request -> admin review -> approve/reject -> mark-paid flow as
//       requestWithdrawal(), with its own minimum/fee settings
//       (a2c_withdrawal_*), its own hold-debit (type 'a2c_credit',
//       reference prefix ZPA2CWD-), and source_type 'a2c_earnings';
//   (b) move it into the main wallet instantly via transferA2cToWallet()
//       - an internal transfer, no admin step: debit 'a2c_credit'
//       (ZPA2CXFER-<id>) + credit 'funding' (ZPA2CXFERIN-<id>), which
//       deliberately makes the money follow normal funded-deposit
//       withdrawal rules from then on. Because the ZPA2CXFER- debit is
//       foreign to the funded pool, the transfer nets out cleanly: the
//       funded pool GROWS by exactly the transferred amount instead of
//       the transfer eating money that was never funded.
//
// REWARDS WALLETS (added 2026-12, see rewardsClaim.ts): claimed
// cashback + referral bonus + daily check-in rewards form their own
// withdrawable pool (getRewardsWithdrawableBalance) with its own
// request flow (source_type 'rewards_earnings', hold type
// 'rewards_withdrawal', reference prefix ZPRWWD-). The funded pool's
// exclusion of cashback/referral/daily_streak CREDITS is unchanged -
// this is a new pool beside it, not a relaxation of the old rule.
//
// POOL DEBIT MODEL (why the four derivations below differ): a pool's
// withdrawable balance = its credits minus the debits that belong to
// it, clamped to the current wallet balance:
//   funded     : ALL debits except foreign-pool ones (holds from the
//                other three pools never touch funded money)
//   ambassador : ALL debits except other pools' holds (its own
//                ambassador_payout holds count)
//   a2c/rewards: ONLY debits tagged against that pool
// Spending (purchases, upgrades, adjustments) reduces every pool, and
// each pool is clamped to the real balance, so no naira can leave
// twice: the final guard is always debitWallet's balance >= amount
// check at hold time.

import { randomUUID } from "crypto"
import { d1Query } from "@/lib/d1"
import { getWalletBalance, debitWallet, refundWallet, creditWallet } from "@/src/services/wallet"
import { findMatchingFundingSource } from "@/src/services/fundingSource"
import { getSettingNumber, getSetting } from "@/src/services/siteSettings"
import { checkPinWithLimit } from "@/src/services/pinGuard"
import type { WalletTransactionType } from "@/src/types"
import {
  getApprovedAmbassador,
  getAmbassadorWithdrawableBalance,
  isAmbassadorPayoutWithdrawal,
  AMBASSADOR_PAYOUT_REFERENCE_PREFIX,
} from "@/src/services/ambassador"

// ── Schema detection for the optional source_type column ─────────────
// migrations/schema.sql historically shipped TWO different
// CREATE TABLE IF NOT EXISTS withdrawals blocks (only the first wins on
// a fresh DB, but the live D1 may have been built from either), so the
// ambassador payout tag is written to source_type ONLY when the column
// actually exists, and the ZPAMBWD- ledger reference (plus the
// withdrawals-table join below) carries the tag on every other shape.
// Detection parses sqlite_master — the same PRAGMA-free pattern the
// user-deletion route uses, because D1's HTTP path is unreliable with
// PRAGMA — and caches per isolate: a live table's CREATE text does not
// change under this code.
let withdrawalsColumnsCache: string[] | null = null

export async function getWithdrawalsColumns(nativeDB?: any): Promise<string[]> {
  if (withdrawalsColumnsCache) return withdrawalsColumnsCache
  const result = await d1Query(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'withdrawals'",
    [],
    nativeDB,
  )
  const createSql: string = result.results?.[0]?.sql ?? ""
  withdrawalsColumnsCache = parseCreateTableColumns(createSql)
  return withdrawalsColumnsCache
}

// Extracts column names from a CREATE TABLE statement: the text between
// the outermost parens, split on TOP-LEVEL commas only (so a
// UNIQUE(a, b) table constraint is never mistaken for two columns),
// keeping each definition's leading identifier and dropping SQL
// constraint keywords.
function parseCreateTableColumns(createSql: string): string[] {
  const open = createSql.indexOf("(")
  const close = createSql.lastIndexOf(")")
  if (open < 0 || close <= open) return []
  const body = createSql.slice(open + 1, close)
  const parts: string[] = []
  let depth = 0
  let current = ""
  for (const ch of body) {
    if (ch === "(") depth++
    else if (ch === ")") depth--
    if (ch === "," && depth === 0) {
      parts.push(current)
      current = ""
    } else {
      current += ch
    }
  }
  if (current.trim()) parts.push(current)
  const constraintKeywords = new Set(["primary", "unique", "check", "foreign", "constraint"])
  const columns: string[] = []
  for (const part of parts) {
    const name = (part.trim().split(/\s+/)[0] ?? "").replace(/^"(.*)"$/, "$1").toLowerCase()
    if (!name || constraintKeywords.has(name)) continue
    columns.push(name)
  }
  return columns
}

// ── Pool balance core ────────────────────────────────────────────────
// Reference prefixes burned into the wallet LEDGER for A2C holds and
// transfers. The pool math keys on the ledger TYPE ('a2c_credit'
// debits), which survives ledger archival via pool_wallet_rollup; the
// prefixes keep references unique, replay-safe, and identifiable in
// admin views, history and the rejection/cancel paths.
export const A2C_WITHDRAWAL_REFERENCE_PREFIX = "ZPA2CWD-"
export const A2C_TRANSFER_OUT_REFERENCE_PREFIX = "ZPA2CXFER-"
export const A2C_TRANSFER_IN_REFERENCE_PREFIX = "ZPA2CXFERIN-"
export const A2C_WITHDRAWAL_REFUND_PREFIX = "ZPA2CWDREF-"
export const A2C_TRANSFER_UNDO_PREFIX = "ZPA2CXFERUNDO-"

export const REWARDS_TRANSFER_OUT_REFERENCE_PREFIX = "ZPRWXFER-"
export const REWARDS_TRANSFER_IN_REFERENCE_PREFIX = "ZPRWXFERIN-"
export const REWARDS_TRANSFER_UNDO_PREFIX = "ZPRWXFERUNDO-"

// Reference prefixes for REWARDS withdrawal holds and their refunds.
export const REWARDS_WITHDRAWAL_REFERENCE_PREFIX = "ZPRWWD-"
export const REWARDS_WITHDRAWAL_REFUND_PREFIX = "ZPRWWDREF-"

// Ledger credit types that fill the REWARDS pool: claimed cashback,
// claimed referral bonus, claimed daily check-in rewards, plus the
// 'rewards_withdrawal' credits that only ever come from a rejected
// withdrawal's refund riding its own pool type.
export const REWARDS_POOL_CREDIT_TYPES: WalletTransactionType[] = [
  "cashback",
  "referral_bonus",
  "daily_streak",
  "rewards_withdrawal",
]

// Reference prefix of a FUNDED withdrawal hold (type 'admin_adjustment'):
// the only debit flavor the ambassador pool must additionally exclude,
// because a funded hold is the funded pool's money in flight, never
// ambassador money.
export const FUNDED_WITHDRAWAL_REFERENCE_PREFIX = "ZPWD-"

// Ledger types whose DEBITS belong to a pool other than the funded one.
// Keys the funded-pool exclusion and the ambassador-pool exclusion.
const FOREIGN_POOL_DEBIT_TYPES: WalletTransactionType[] = ["ambassador_payout", "a2c_credit", "rewards_withdrawal"]

// NON-FUNDED CREDIT TYPES - ledger credits that must never count toward the
// funded-deposit pool. deriveFundedPool() counts ONLY 'funding' credits, so
// everything not in that single allowed type is excluded by construction;
// this list documents the deliberate exclusions that matter for money
// entering the wallet from other users or products:
//   - 'wallet_transfer_in' : money RECEIVED from another user's
//     wallet-to-wallet transfer (see src/services/walletTransfer.ts).
//     Spend-only: it can pay for any service, but it is never withdrawable
//     and never re-sendable (sending is gated on the funded pool, so
//     received money cannot loop back out as a transfer or a withdrawal).
//   - 'gift_redeem'        : value received by redeeming a gift code (see
//     src/services/gifts.ts). Spend-only for the same anti-laundering
//     reason: gifts must never become a withdrawal laundering route.
// The funded pool's debits DO include 'wallet_transfer_out' and
// 'gift_create' (they are not foreign-pool debits) - sending a transfer or
// creating a gift spends real funded money first, which is exactly what
// keeps both features inside the funded pool.
const NON_FUNDED_CREDIT_TYPES: WalletTransactionType[] = ["wallet_transfer_in", "gift_redeem"]
export { NON_FUNDED_CREDIT_TYPES }

export interface PoolLedgerTotals {
  balanceKobo: number
  /** Completed credits grouped by ledger type (live rows only). */
  liveCredits: Record<string, number>
  /** Completed debits grouped by ledger type (live rows only). */
  liveDebits: Record<string, number>
  /** Archived (retention-folded) totals from wallet_ledger_rollup. */
  archivedFundingCreditsKobo: number
  archivedTotalDebitsKobo: number
  /** Archived pool-specific totals from pool_wallet_rollup. */
  archivedAmbassadorDebitsKobo: number
  archivedA2cDebitsKobo: number
  archivedRewardsDebitsKobo: number
  archivedFundedHoldsKobo: number
  archivedA2cCreditsKobo: number
  archivedRewardsCreditsKobo: number
}

/**
 * ONE batched pass over everything every pool derivation needs: the
 * wallet balance, the user's whole completed ledger grouped by
 * type+direction (a single GROUP BY instead of one SUM query per pool),
 * and both retention rollups. Callers derive any pool from the result
 * in plain arithmetic - no per-pool round trips, no schema
 * introspection. Used by getWithdrawableBalance,
 * getA2cWithdrawableBalance and getCombinedPoolBalances.
 */
async function loadPoolLedgerTotals(userId: string, nativeDB?: any): Promise<PoolLedgerTotals> {
  const [balanceResult, grouped, ledgerRollup, poolRollup] = await Promise.all([
    d1Query("SELECT balance_kobo FROM wallets WHERE user_id = ?", [userId], nativeDB),
    // One pass over the user's completed ledger, grouped by type and
    // direction. Every live sum (funding credits, all debits, per-pool
    // debits/credits) is derived from these rows in JS below.
    d1Query(
      `SELECT type, direction, COALESCE(SUM(amount_kobo), 0) AS total FROM wallet_transactions
       WHERE user_id = ? AND status = 'completed'
       GROUP BY type, direction`,
      [userId],
      nativeDB,
    ),
    // Totals of wallet_transactions rows the retention job has already
    // archived to R2 and deleted from D1. Without adding these back, old
    // funding credits would vanish from the funded sum while recent debits
    // stay, wrongly shrinking what the user can withdraw.
    d1Query(`SELECT funding_credits_kobo, total_debits_kobo FROM wallet_ledger_rollup WHERE user_id = ?`, [userId], nativeDB),
    // Pool-specific totals the same job folded BEFORE deleting rows
    // (migrations/2026-12-pools.sql): foreign-pool debits and
    // a2c/rewards credits would otherwise silently deflate their pools.
    d1Query(
      `SELECT ambassador_debits_kobo, a2c_debits_kobo, rewards_debits_kobo, funded_holds_kobo, a2c_credits_kobo, rewards_credits_kobo
         FROM pool_wallet_rollup WHERE user_id = ?`,
      [userId],
      nativeDB,
    ),
  ])

  const liveCredits: Record<string, number> = {}
  const liveDebits: Record<string, number> = {}
  for (const row of grouped.results ?? []) {
    const bucket = row.direction === "debit" ? liveDebits : liveCredits
    bucket[row.type] = (bucket[row.type] ?? 0) + (row.total ?? 0)
  }

  const archivedLedger = ledgerRollup.results?.[0]
  const archivedPool = poolRollup.results?.[0]

  return {
    balanceKobo: balanceResult.results?.[0]?.balance_kobo ?? 0,
    liveCredits,
    liveDebits,
    archivedFundingCreditsKobo: Number(archivedLedger?.funding_credits_kobo) || 0,
    archivedTotalDebitsKobo: Number(archivedLedger?.total_debits_kobo) || 0,
    archivedAmbassadorDebitsKobo: Number(archivedPool?.ambassador_debits_kobo) || 0,
    archivedA2cDebitsKobo: Number(archivedPool?.a2c_debits_kobo) || 0,
    archivedRewardsDebitsKobo: Number(archivedPool?.rewards_debits_kobo) || 0,
    archivedFundedHoldsKobo: Number(archivedPool?.funded_holds_kobo) || 0,
    archivedA2cCreditsKobo: Number(archivedPool?.a2c_credits_kobo) || 0,
    archivedRewardsCreditsKobo: Number(archivedPool?.rewards_credits_kobo) || 0,
  }
}

function sumDebitTypes(totals: PoolLedgerTotals, types: string[]): number {
  let sum = 0
  for (const type of types) sum += totals.liveDebits[type] ?? 0
  return sum
}

/** Live debits belonging to a pool OTHER than the funded one. */
function liveForeignDebitTotal(totals: PoolLedgerTotals): number {
  return sumDebitTypes(totals, FOREIGN_POOL_DEBIT_TYPES)
}

/** Sum of ALL live completed debits, whatever their type. */
function liveDebitAll(totals: PoolLedgerTotals): number {
  let sum = 0
  for (const amount of Object.values(totals.liveDebits)) sum += amount
  return sum
}

/**
 * FUNDED-DEPOSIT pool. Same rule as always - only 'funding' credits
 * count, every real debit reduces it - extended so foreign-pool holds
 * (ambassador payouts, A2C withdrawals/transfers, rewards withdrawals)
 * are excluded, live AND archived. This is what lets an A2C transfer
 * credit 'funding' without the paired a2c_credit debit eating the
 * transferred amount back out of the funded pool.
 */
function deriveFundedPool(totals: PoolLedgerTotals): number {
  const fundingCredits = (totals.liveCredits.funding ?? 0) + totals.archivedFundingCreditsKobo
  const foreignDebits = liveForeignDebitTotal(totals) + totals.archivedAmbassadorDebitsKobo + totals.archivedA2cDebitsKobo + totals.archivedRewardsDebitsKobo
  const totalDebits = liveDebitAll(totals) + totals.archivedTotalDebitsKobo - foreignDebits
  const withdrawable = fundingCredits - totalDebits
  // Never report more than the actual current balance (a safety clamp
  // in case of any rounding/edge-case drift) and never negative.
  return Math.max(0, Math.min(withdrawable, totals.balanceKobo))
}

/** AIRTIME-TO-CASH pool: a2c_credit credits minus a2c-tagged debits. */
function deriveA2cPool(totals: PoolLedgerTotals): number {
  const credits = (totals.liveCredits.a2c_credit ?? 0) + totals.archivedA2cCreditsKobo
  const debits = (totals.liveDebits.a2c_credit ?? 0) + totals.archivedA2cDebitsKobo
  return Math.max(0, Math.min(credits - debits, totals.balanceKobo))
}

/**
 * REWARDS pool: claimed cashback + referral bonus + daily check-in
 * credits (live + archived) minus debits tagged against this pool
 * (rewards withdrawal holds ZPRWWD-, live + archived). Only CLAIMED
 * rewards can appear here as credits - unclaimed rewards live in the
 * cashback_awards/referrals/daily_streak_checkins tables until the
 * user claims them onto the ledger, so they are never double-counted.
 * The funded pool's exclusion of these credit types is untouched: this
 * is a new pool beside it, not a change to funded-deposit math.
 */
function deriveRewardsPool(totals: PoolLedgerTotals): number {
  let credits = totals.archivedRewardsCreditsKobo
  for (const type of REWARDS_POOL_CREDIT_TYPES) credits += totals.liveCredits[type] ?? 0
  const debits = (totals.liveDebits.rewards_withdrawal ?? 0) + totals.archivedRewardsDebitsKobo
  return Math.max(0, Math.min(credits - debits, totals.balanceKobo))
}

export async function getWithdrawableBalance(userId: string, nativeDB?: any): Promise<number> {
  return deriveFundedPool(await loadPoolLedgerTotals(userId, nativeDB))
}

/**
 * The Airtime-to-Cash pool: every completed 'a2c_credit' credit
 * (conversions + rejection refunds, live + archived) minus the
 * a2c-tagged debits (withdrawal holds ZPA2CWD- and transfers to the
 * main wallet ZPA2CXFER-, live + archived), clamped to the current
 * wallet balance - the A2C money shares one wallet with everything
 * else, so the pool can never promise more than the wallet holds.
 */
export async function getA2cWithdrawableBalance(userId: string, nativeDB?: any): Promise<number> {
  return deriveA2cPool(await loadPoolLedgerTotals(userId, nativeDB))
}

/**
 * The Rewards pool (see deriveRewardsPool). Same clamp discipline as
 * the other pools: never more than the wallet actually holds.
 */
export async function getRewardsWithdrawableBalance(userId: string, nativeDB?: any): Promise<number> {
  return deriveRewardsPool(await loadPoolLedgerTotals(userId, nativeDB))
}

/**
 * All three user-facing pools from ONE batched ledger pass (one GROUP BY
 * over wallet_transactions plus both rollups) - what the dashboard
 * summary route uses so a page load costs a single query round instead
 * of three separate pool computations.
 */
export async function getCombinedPoolBalances(
  userId: string,
  nativeDB?: any,
): Promise<{ fundedKobo: number; a2cKobo: number; rewardsKobo: number }> {
  const totals = await loadPoolLedgerTotals(userId, nativeDB)
  return {
    fundedKobo: deriveFundedPool(totals),
    a2cKobo: deriveA2cPool(totals),
    rewardsKobo: deriveRewardsPool(totals),
  }
}

export interface WithdrawalRequestResult {
  success: boolean
  withdrawalId?: string
  message: string
}

export async function requestWithdrawal(
  params: {
    userId: string
    amountKobo: number
    bankName: string
    accountNumber: string
    accountName: string
    bankCode?: string
    transactionPin: string
  },
  nativeDB?: any,
): Promise<WithdrawalRequestResult> {
  return requestWithdrawalInternal(params, "funded", nativeDB)
}

/**
 * Ambassador earnings payout — SAME checks and SAME admin flow as
 * requestWithdrawal (PIN, minimum amount, funding-source guardrail,
 * fee, hold-debit, pending row for the existing /admin/withdrawals
 * queue), but the eligible amount is the ambassador earnings pool
 * (getAmbassadorWithdrawableBalance) instead of the funded-wallet
 * balance, gated on approved + can_withdraw. See the AMBASSADOR
 * PAYOUTS note in this file's header.
 */
export async function requestAmbassadorWithdrawal(
  params: {
    userId: string
    amountKobo: number
    bankName: string
    accountNumber: string
    accountName: string
    bankCode?: string
    transactionPin: string
  },
  nativeDB?: any,
): Promise<WithdrawalRequestResult> {
  const ambassador = await getApprovedAmbassador(params.userId, nativeDB)
  if (!ambassador) {
    return { success: false, message: "Only approved ambassadors can request a payout of ambassador earnings." }
  }
  if (!ambassador.can_withdraw) {
    return { success: false, message: "Cash payouts are currently disabled for your ambassador account." }
  }
  return requestWithdrawalInternal(params, "ambassador_earnings", nativeDB)
}

/**
 * Airtime-to-Cash earnings withdrawal - SAME checks and SAME admin flow
 * as requestWithdrawal (PIN, minimum amount, funding-source guardrail,
 * fee, hold-debit, pending row for the existing /admin/withdrawals
 * queue), but the eligible amount is the A2C pool
 * (getA2cWithdrawableBalance) and the hold-debit is tagged against that
 * pool (type 'a2c_credit', reference ZPA2CWD-). See the A2C WALLETS
 * note in this file's header.
 */
export async function requestA2cWithdrawal(
  params: {
    userId: string
    amountKobo: number
    bankName: string
    accountNumber: string
    accountName: string
    bankCode?: string
    transactionPin: string
  },
  nativeDB?: any,
): Promise<WithdrawalRequestResult> {
  return requestWithdrawalInternal(params, "a2c_earnings", nativeDB)
}

/**
 * Rewards earnings withdrawal - SAME checks and SAME admin flow as
 * requestWithdrawal, but the eligible amount is the Rewards pool
 * (getRewardsWithdrawableBalance: claimed cashback + referral bonus +
 * daily check-in rewards) and the hold-debit is tagged against that
 * pool (type 'rewards_withdrawal', reference ZPRWWD-). See the REWARDS
 * WALLETS note in this file's header.
 */
export async function requestRewardsWithdrawal(
  params: {
    userId: string
    amountKobo: number
    bankName: string
    accountNumber: string
    accountName: string
    bankCode?: string
    transactionPin: string
  },
  nativeDB?: any,
): Promise<WithdrawalRequestResult> {
  return requestWithdrawalInternal(params, "rewards_earnings", nativeDB)
}

export interface A2cTransferResult {
  success: boolean
  message: string
  transferredKobo?: number
  newBalanceKobo?: number
  newA2cKobo?: number
}

/**
 * Moves some or all of the user's Airtime-to-Cash balance into their
 * main spendable wallet, instantly and with no admin step - it is an
 * internal transfer between the user's own buckets, not a cash-out.
 *
 * Mechanics (deliberate, per the product decision): debit the A2C pool
 * ('a2c_credit', reference ZPA2CXFER-<id>) and credit the main wallet
 * as a REAL funding credit ('funding', reference ZPA2CXFERIN-<id>) so
 * the transferred money follows normal funded-deposit withdrawal rules
 * afterward. The ZPA2CXFER- debit is foreign to the funded pool, so
 * the two legs net out exactly: funded pool +X, A2C pool -X, balance
 * unchanged.
 *
 * Ordering is debit-first (money can never appear from nowhere), and
 * if the credit leg ever throws after the debit applied, the debit is
 * undone with its own replay-safe ZPA2CXFERUNDO- credit so a failed
 * transfer cannot silently strand A2C money. PIN-gated like every
 * other wallet debit path.
 */
export async function transferA2cToWallet(
  userId: string,
  amountKobo: number,
  transactionPin: string,
  nativeDB?: any,
): Promise<A2cTransferResult> {
  if (!Number.isInteger(amountKobo) || amountKobo <= 0) {
    return { success: false, message: "Enter the amount to transfer to your wallet" }
  }

  const userResult = await d1Query("SELECT transaction_pin_hash FROM users WHERE id = ?", [userId], nativeDB)
  const user = userResult.results?.[0]
  if (!user) return { success: false, message: "User not found" }
  if (!user.transaction_pin_hash) {
    return { success: false, message: "Please set a transaction PIN before moving money" }
  }
  const pinCheck = await checkPinWithLimit(userId, transactionPin, user.transaction_pin_hash, nativeDB)
  if (!pinCheck.ok) {
    return { success: false, message: pinCheck.message }
  }

  const a2cBalance = await getA2cWithdrawableBalance(userId, nativeDB)
  if (amountKobo > a2cBalance) {
    return {
      success: false,
      message: `You can transfer up to ₦${(a2cBalance / 100).toLocaleString()} of your Airtime-to-Cash balance right now.`,
    }
  }

  const transferId = randomUUID()
  const debit = await debitWallet(
    {
      userId,
      amountKobo,
      type: "a2c_credit",
      reference: `${A2C_TRANSFER_OUT_REFERENCE_PREFIX}${transferId}`,
      metadata: { kind: "a2c_transfer_to_wallet", transferId },
    },
    nativeDB,
  )
  if (!debit.success) {
    return { success: false, message: debit.message ?? "Insufficient Airtime-to-Cash balance" }
  }

  try {
    await creditWallet(
      {
        userId,
        amountKobo,
        type: "funding",
        reference: `${A2C_TRANSFER_IN_REFERENCE_PREFIX}${transferId}`,
        metadata: { kind: "a2c_transfer_in", transferId },
      },
      nativeDB,
    )
  } catch (err) {
    // The main-wallet credit failed after the A2C debit applied. Undo
    // the debit (own replay-safe reference) so nothing is stranded,
    // then surface the error.
    await creditWallet(
      {
        userId,
        amountKobo,
        type: "a2c_credit",
        reference: `${A2C_TRANSFER_UNDO_PREFIX}${transferId}`,
        metadata: { kind: "a2c_transfer_undo", transferId },
      },
      nativeDB,
    ).catch((undoErr) => console.error("[withdrawals] a2c transfer undo failed:", transferId, undoErr))
    throw err
  }

  const [newBalanceKobo, newA2cKobo] = await Promise.all([
    getWalletBalance(userId, nativeDB),
    getA2cWithdrawableBalance(userId, nativeDB),
  ])

  return {
    success: true,
    message: "Transferred to your main wallet.",
    transferredKobo: amountKobo,
    newBalanceKobo,
    newA2cKobo,
  }
}

export interface RewardsTransferResult {
  success: boolean
  message: string
  transferredKobo?: number
  newBalanceKobo?: number
  newRewardsKobo?: number
}

/**
 * Moves some or all of the user's Rewards balance (claimed cashback +
 * referral bonus + daily-streak rewards) into their main spendable
 * wallet, instantly and with no admin step - mirrors transferA2cToWallet
 * exactly, just against the Rewards pool.
 *
 * Mechanics: debit the Rewards pool ('rewards_withdrawal', reference
 * ZPRWXFER-<id>) and credit the main wallet as a REAL funding credit
 * ('funding', reference ZPRWXFERIN-<id>) so the transferred money
 * follows normal funded-deposit withdrawal rules afterward. The
 * ZPRWXFER- debit is foreign to the funded pool, so the two legs net
 * out exactly: funded pool +X, Rewards pool -X, balance unchanged.
 *
 * Ordering is debit-first, and if the credit leg throws after the debit
 * applied, the debit is undone with its own replay-safe ZPRWXFERUNDO-
 * credit so a failed transfer cannot silently strand Rewards money.
 * PIN-gated like every other wallet debit path.
 */
export async function transferRewardsToWallet(
  userId: string,
  amountKobo: number,
  transactionPin: string,
  nativeDB?: any,
): Promise<RewardsTransferResult> {
  if (!Number.isInteger(amountKobo) || amountKobo <= 0) {
    return { success: false, message: "Enter the amount to transfer to your wallet" }
  }

  const userResult = await d1Query("SELECT transaction_pin_hash FROM users WHERE id = ?", [userId], nativeDB)
  const user = userResult.results?.[0]
  if (!user) return { success: false, message: "User not found" }
  if (!user.transaction_pin_hash) {
    return { success: false, message: "Please set a transaction PIN before moving money" }
  }
  const pinCheck = await checkPinWithLimit(userId, transactionPin, user.transaction_pin_hash, nativeDB)
  if (!pinCheck.ok) {
    return { success: false, message: pinCheck.message }
  }

  const rewardsBalance = await getRewardsWithdrawableBalance(userId, nativeDB)
  if (amountKobo > rewardsBalance) {
    return {
      success: false,
      message: `You can transfer up to ₦${(rewardsBalance / 100).toLocaleString()} of your Rewards balance right now.`,
    }
  }

  const transferId = randomUUID()
  const debit = await debitWallet(
    {
      userId,
      amountKobo,
      type: "rewards_withdrawal",
      reference: `${REWARDS_TRANSFER_OUT_REFERENCE_PREFIX}${transferId}`,
      metadata: { kind: "rewards_transfer_to_wallet", transferId },
    },
    nativeDB,
  )
  if (!debit.success) {
    return { success: false, message: debit.message ?? "Insufficient Rewards balance" }
  }

  try {
    await creditWallet(
      {
        userId,
        amountKobo,
        type: "funding",
        reference: `${REWARDS_TRANSFER_IN_REFERENCE_PREFIX}${transferId}`,
        metadata: { kind: "rewards_transfer_in", transferId },
      },
      nativeDB,
    )
  } catch (err) {
    // The main-wallet credit failed after the Rewards debit applied.
    // Undo the debit (own replay-safe reference) so nothing is
    // stranded, then surface the error.
    await creditWallet(
      {
        userId,
        amountKobo,
        type: "rewards_withdrawal",
        reference: `${REWARDS_TRANSFER_UNDO_PREFIX}${transferId}`,
        metadata: { kind: "rewards_transfer_undo", transferId },
      },
      nativeDB,
    ).catch((undoErr) => console.error("[withdrawals] rewards transfer undo failed:", transferId, undoErr))
    throw err
  }

  const [newBalanceKobo, newRewardsKobo] = await Promise.all([
    getWalletBalance(userId, nativeDB),
    getRewardsWithdrawableBalance(userId, nativeDB),
  ])

  return {
    success: true,
    message: "Transferred to your main wallet.",
    transferredKobo: amountKobo,
    newBalanceKobo,
    newRewardsKobo,
  }
}

// Per-source configuration for the shared withdrawal flow. Minimum/fee
// pairs follow the existing withdrawal_min_amount_kobo /
// withdrawal_fee_kobo naming convention; 'funded' and
// 'ambassador_earnings' keep reading the ORIGINAL pair exactly as they
// always have. The debit type + reference prefix tag each hold so the
// pool math (and every admin view) can tell the pools apart.
interface WithdrawalSourceConfig {
  minSettingKey: string
  minFallbackKobo: number
  feeSettingKey: string
  feeFallbackKobo: number
  debitType: WalletTransactionType
  referencePrefix: string
}

const WITHDRAWAL_SOURCE_CONFIG: Record<WithdrawalSource, WithdrawalSourceConfig> = {
  funded: {
    minSettingKey: "withdrawal_min_amount_kobo",
    minFallbackKobo: 100000,
    feeSettingKey: "withdrawal_fee_kobo",
    feeFallbackKobo: 0,
    debitType: "admin_adjustment",
    referencePrefix: "ZPWD-",
  },
  ambassador_earnings: {
    // Ambassador payouts have always ridden the original minimum/fee
    // pair and keep doing so.
    minSettingKey: "withdrawal_min_amount_kobo",
    minFallbackKobo: 100000,
    feeSettingKey: "withdrawal_fee_kobo",
    feeFallbackKobo: 0,
    debitType: "ambassador_payout",
    referencePrefix: AMBASSADOR_PAYOUT_REFERENCE_PREFIX,
  },
  a2c_earnings: {
    minSettingKey: "a2c_withdrawal_min_amount_kobo",
    minFallbackKobo: 100000,
    feeSettingKey: "a2c_withdrawal_fee_kobo",
    feeFallbackKobo: 5000,
    debitType: "a2c_credit",
    referencePrefix: A2C_WITHDRAWAL_REFERENCE_PREFIX,
  },
  rewards_earnings: {
    minSettingKey: "rewards_withdrawal_min_amount_kobo",
    minFallbackKobo: 50000,
    feeSettingKey: "rewards_withdrawal_fee_kobo",
    feeFallbackKobo: 5000,
    debitType: "rewards_withdrawal",
    referencePrefix: "ZPRWWD-",
  },
}

export type WithdrawalSource = "funded" | "ambassador_earnings" | "a2c_earnings" | "rewards_earnings"

/**
 * Admin-set minimum and fee for a given pool, in kobo. Exposed so the
 * withdraw page can show and enforce the correct minimum per pool BEFORE
 * the user fills in a PIN and submits, instead of only finding out from
 * a server rejection after the fact.
 */
export async function getWithdrawalLimits(
  source: WithdrawalSource,
  nativeDB?: any,
): Promise<{ minAmountKobo: number; feeKobo: number }> {
  const config = WITHDRAWAL_SOURCE_CONFIG[source]
  const [minAmountKobo, feeKobo] = await Promise.all([
    getSettingNumber(config.minSettingKey, config.minFallbackKobo, nativeDB),
    getSettingNumber(config.feeSettingKey, config.feeFallbackKobo, nativeDB),
  ])
  return { minAmountKobo, feeKobo }
}

/**
 * REFUND MONTHLY REQUEST CAP (admin-configurable, 'funded' source ONLY):
 * admin sets how many refund withdrawal REQUESTS a user may submit per
 * calendar month via the 'refund_withdrawal_monthly_limit' setting (0 =
 * unlimited). Once a user has reached that count this month, they must
 * wait for next month to request again - this counts REQUESTS made
 * (pending, approved, rejected, paid, cancelled all count: the cap is on
 * how often someone can ask, not on how many succeed), not approvals.
 * Ambassador/A2C/Rewards withdrawals are a different source and are
 * never subject to this - they can be requested at any time, as before.
 */
const REFUND_MONTHLY_LIMIT_SETTING_KEY = "refund_withdrawal_monthly_limit"

export interface RefundMonthlyUsage {
  limit: number // 0 means unlimited
  usedThisMonth: number
  remaining: number | null // null when unlimited
}

/** Start of the current calendar month, UTC, as a 'YYYY-MM-DD HH:MM:SS' D1/SQLite datetime string. */
function startOfCurrentMonthSql(): string {
  const now = new Date()
  const y = now.getUTCFullYear()
  const m = String(now.getUTCMonth() + 1).padStart(2, "0")
  return `${y}-${m}-01 00:00:00`
}

/**
 * How many 'funded' (refund) withdrawal requests this user has already
 * made this calendar month, against the admin-set limit. Used both to
 * gate new requests server-side and to show the user/admin where they
 * stand.
 */
export async function getRefundWithdrawalMonthlyUsage(userId: string, nativeDB?: any): Promise<RefundMonthlyUsage> {
  const limit = await getSettingNumber(REFUND_MONTHLY_LIMIT_SETTING_KEY, 5, nativeDB)
  const columns = await getWithdrawalsColumns(nativeDB)
  const sourceExpr = withdrawalSourceSql("w", columns.includes("source_type"))
  const result = await d1Query(
    `SELECT COUNT(*) AS cnt FROM withdrawals w
      WHERE w.user_id = ? AND w.created_at >= ? AND ${sourceExpr} = 'funded'`,
    [userId, startOfCurrentMonthSql()],
    nativeDB,
  )
  const usedThisMonth = Number(result.results?.[0]?.cnt) || 0
  return {
    limit,
    usedThisMonth,
    remaining: limit > 0 ? Math.max(0, limit - usedThisMonth) : null,
  }
}

/** Pool balance a given withdrawal source draws from. */
async function getSourceWithdrawableBalance(source: WithdrawalSource, userId: string, nativeDB?: any): Promise<number> {
  if (source === "ambassador_earnings") return getAmbassadorWithdrawableBalance(userId, nativeDB)
  if (source === "a2c_earnings") return getA2cWithdrawableBalance(userId, nativeDB)
  if (source === "rewards_earnings") return getRewardsWithdrawableBalance(userId, nativeDB)
  return getWithdrawableBalance(userId, nativeDB)
}

function getSourceInsufficientMessage(source: WithdrawalSource, withdrawable: number): string {
  if (source === "ambassador_earnings") {
    return `You can withdraw up to ₦${(withdrawable / 100).toLocaleString()} of your ambassador earnings right now.`
  }
  if (source === "a2c_earnings") {
    return `You can withdraw up to ₦${(withdrawable / 100).toLocaleString()} of your Airtime-to-Cash balance right now.`
  }
  if (source === "rewards_earnings") {
    return `You can withdraw up to ₦${(withdrawable / 100).toLocaleString()} of your Rewards balance right now.`
  }
  return `You can refund up to ₦${(withdrawable / 100).toLocaleString()}. Cashback and referral bonus can't be refunded, they can only be used for purchases.`
}

function getSourceSubmittedMessage(source: WithdrawalSource): string {
  if (source === "ambassador_earnings") return "Payout request submitted. You'll be notified once it's processed."
  if (source === "a2c_earnings") return "Withdrawal request submitted. You'll be notified once it's processed."
  if (source === "rewards_earnings") return "Withdrawal request submitted. You'll be notified once it's processed."
  return "Refund request submitted. You'll be notified once it's processed."
}

async function requestWithdrawalInternal(
  params: {
    userId: string
    amountKobo: number
    bankName: string
    accountNumber: string
    accountName: string
    bankCode?: string
    transactionPin: string
  },
  source: WithdrawalSource,
  nativeDB?: any,
): Promise<WithdrawalRequestResult> {
  const sourceConfig = WITHDRAWAL_SOURCE_CONFIG[source]

  // Verify transaction PIN — same rate-limited check every purchase
  // route uses. Withdrawals move real money out of the platform, so
  // this must not be skippable.
  const userResult = await d1Query("SELECT transaction_pin_hash FROM users WHERE id = ?", [params.userId], nativeDB)
  const user = userResult.results?.[0]
  if (!user) return { success: false, message: "User not found" }
  if (!user.transaction_pin_hash) {
    return { success: false, message: "Please set a transaction PIN before requesting a payout" }
  }
  const pinCheck = await checkPinWithLimit(params.userId, params.transactionPin, user.transaction_pin_hash, nativeDB)
  if (!pinCheck.ok) {
    return { success: false, message: pinCheck.message }
  }

  const minAmount = await getSettingNumber(sourceConfig.minSettingKey, sourceConfig.minFallbackKobo, nativeDB)
  if (params.amountKobo < minAmount) {
    return { success: false, message: `Minimum amount is ₦${(minAmount / 100).toLocaleString()}` }
  }

  // REFUND MONTHLY REQUEST CAP - 'funded' source only. Ambassador/A2C/
  // Rewards withdrawals are a different source and can be requested at
  // any time, uncapped by this setting.
  if (source === "funded") {
    const usage = await getRefundWithdrawalMonthlyUsage(params.userId, nativeDB)
    if (usage.limit > 0 && usage.usedThisMonth >= usage.limit) {
      return {
        success: false,
        message: `You've reached the limit of ${usage.limit} refund withdrawal request${usage.limit === 1 ? "" : "s"} this month. You can request again next month.`,
      }
    }
  }

  const withdrawable = await getSourceWithdrawableBalance(source, params.userId, nativeDB)
  if (params.amountKobo > withdrawable) {
    return { success: false, message: getSourceInsufficientMessage(source, withdrawable) }
  }

  // Mandatory guardrail: the destination account must be one this
  // user has actually funded their wallet from before.
  const matchedSourceId = await findMatchingFundingSource(params.userId, params.accountNumber, nativeDB)
  if (!matchedSourceId) {
    return {
      success: false,
      message: "You can only get a payout to a bank account you've previously funded your wallet from. Fund from this account first, or choose an account you've used before.",
    }
  }

  const feeKobo = await getSettingNumber(sourceConfig.feeSettingKey, sourceConfig.feeFallbackKobo, nativeDB)
  const netAmountKobo = Math.max(0, params.amountKobo - feeKobo)

  // Deduct immediately (held pending admin processing) - same pattern
  // Zamorax Marketplace uses for seller withdrawals. Every pool's hold
  // gets its own ledger type and reference prefix so the pool math and
  // admin views can tell them apart without depending on the optional
  // source_type column.
  const withdrawalId = randomUUID()
  const debit = await debitWallet(
    {
      userId: params.userId,
      amountKobo: params.amountKobo,
      type: sourceConfig.debitType, // ledger type; withdrawals table is the real record
      reference: `${sourceConfig.referencePrefix}${withdrawalId}`,
      metadata: { kind: "withdrawal_request", withdrawalId, source },
    },
    nativeDB,
  )

  if (!debit.success) {
    return { success: false, message: debit.message ?? "Insufficient balance" }
  }

  // source_type is only written when the deployed withdrawals table
  // actually has the column (see getWithdrawalsColumns above); the
  // ZPAMBWD- ledger reference tags the payout on every other shape.
  const columns = await getWithdrawalsColumns(nativeDB)
  const hasSourceType = columns.includes("source_type")
  const columnList = hasSourceType
    ? "(id, user_id, amount_kobo, fee_kobo, net_amount_kobo, bank_name, account_number, account_name, bank_code, matched_funding_source_id, source_type, status)"
    : "(id, user_id, amount_kobo, fee_kobo, net_amount_kobo, bank_name, account_number, account_name, bank_code, matched_funding_source_id, status)"
  // Values follow the column order exactly: the request always lands
  // 'pending' (the literal the original INSERT carried), with
  // source_type inserted before it only when the column exists.
  const rowValues = [
    withdrawalId,
    params.userId,
    params.amountKobo,
    feeKobo,
    netAmountKobo,
    params.bankName,
    params.accountNumber,
    params.accountName,
    params.bankCode ?? null,
    matchedSourceId,
  ]
  if (hasSourceType) rowValues.push(source)
  rowValues.push("pending")

  // D1 has no cross-statement transaction (see lib/d1.ts), so the hold
  // debit and the withdrawals INSERT are two independent writes. If the
  // INSERT fails AFTER the debit applied, the money would sit in limbo:
  // the ledger shows a hold no admin queue can see or reject. Compensate
  // by reversing the hold with a deterministic refund reference, so a
  // retry of the reversal can never double-credit.
  try {
    await d1Query(
      `INSERT INTO withdrawals
        ${columnList}
       VALUES (${rowValues.map(() => "?").join(", ")})`,
      rowValues,
      nativeDB,
    )
  } catch (insertErr) {
    console.error(
      `[withdrawals] Failed to persist withdrawal row ${withdrawalId} after hold debit; reversing hold for user ${params.userId}:`,
      insertErr,
    )
    try {
      await refundWallet(
        {
          userId: params.userId,
          amountKobo: params.amountKobo,
          reference: `${sourceConfig.referencePrefix}${withdrawalId}-refund`,
          relatedOrderId: withdrawalId,
        },
        nativeDB,
      )
    } catch (refundErr) {
      // Last-resort log: the hold remains but no row exists. Reconcile
      // manually from the wallet_transactions reference above.
      console.error(
        `[withdrawals] CRITICAL: hold reversal for withdrawal ${withdrawalId} also failed; manual reconciliation required:`,
        refundErr,
      )
    }
    return {
      success: false,
      message: "We could not submit your withdrawal request just now. No money was taken; please try again.",
    }
  }

  return {
    success: true,
    withdrawalId,
    message: getSourceSubmittedMessage(source),
  }
}

/**
 * Classifies which pool a withdrawals row draws from, schema-independently:
 * the source_type column when the row carries it, the ZPAMBWD-/ZPA2CWD-/
 * ZPRWWD- ledger reference prefixes otherwise (rows written before the
 * column existed carry no source_type, but their hold debit's reference
 * always names its pool). Returns 'funded' when nothing matches.
 */
export async function getWithdrawalSource(
  withdrawal: { id: string; source_type?: string | null },
  nativeDB?: any,
): Promise<WithdrawalSource> {
  if (withdrawal.source_type === "ambassador_earnings") return "ambassador_earnings"
  if (withdrawal.source_type === "a2c_earnings") return "a2c_earnings"
  if (withdrawal.source_type === "rewards_earnings") return "rewards_earnings"

  const result = await d1Query(
    `SELECT 'ambassador_earnings' AS src FROM wallet_transactions WHERE reference = ?
     UNION ALL
     SELECT 'a2c_earnings' AS src FROM wallet_transactions WHERE reference = ?
     UNION ALL
     SELECT 'rewards_earnings' AS src FROM wallet_transactions WHERE reference = ?
     LIMIT 1`,
    [
      `${AMBASSADOR_PAYOUT_REFERENCE_PREFIX}${withdrawal.id}`,
      `${A2C_WITHDRAWAL_REFERENCE_PREFIX}${withdrawal.id}`,
      `${REWARDS_WITHDRAWAL_REFERENCE_PREFIX}${withdrawal.id}`,
    ],
    nativeDB,
  )
  const src = result.results?.[0]?.src
  return src === "ambassador_earnings" || src === "a2c_earnings" || src === "rewards_earnings" ? src : "funded"
}

/** Admin rejects a withdrawal - refunds the held amount back to the pool it came from. */
export async function rejectWithdrawal(
  withdrawalId: string,
  reason: string,
  adminUserId: string,
  nativeDB?: any,
): Promise<void> {
  const result = await d1Query("SELECT * FROM withdrawals WHERE id = ?", [withdrawalId], nativeDB)
  const withdrawal = result.results?.[0]
  if (!withdrawal || withdrawal.status !== "pending") return

  const source = await getWithdrawalSource(withdrawal, nativeDB)

  if (source === "ambassador_earnings") {
    // Ambassador payout hold - restore the AMBASSADOR pool, not just
    // the balance. A plain 'refund' credit would leave the pool
    // permanently short by this amount (pool math counts only
    // ambassador-type credits). Crediting as 'ambassador_commission'
    // feeds that math directly; earnings REPORTS are unaffected
    // because they read the ambassador_commissions TABLE, which no
    // rejection ever touches. The ZPAMBWDREF- prefix keeps this
    // refund distinguishable from a regular refund and replay-safe.
    await creditWallet(
      {
        userId: withdrawal.user_id,
        amountKobo: withdrawal.amount_kobo,
        type: "ambassador_commission",
        reference: `ZPAMBWDREF-${withdrawalId}`,
        metadata: { kind: "ambassador_payout_refund", withdrawalId },
      },
      nativeDB,
    )
  } else if (source === "a2c_earnings") {
    // A2C withdrawal hold - restore the A2C pool specifically by
    // crediting back the pool's own ledger type ('a2c_credit'), so
    // getA2cWithdrawableBalance is made whole and the funded pool is
    // untouched by the whole round trip (the hold debit is foreign to
    // it, and an a2c_credit credit never counts as funding). The
    // ZPA2CWDREF- prefix keeps this refund distinguishable from a
    // conversion credit and replay-safe.
    await creditWallet(
      {
        userId: withdrawal.user_id,
        amountKobo: withdrawal.amount_kobo,
        type: "a2c_credit",
        reference: `${A2C_WITHDRAWAL_REFUND_PREFIX}${withdrawalId}`,
        metadata: { kind: "a2c_withdrawal_refund", withdrawalId },
      },
      nativeDB,
    )
  } else if (source === "rewards_earnings") {
    // Rewards withdrawal hold - same shape as the A2C branch: credit
    // back the pool's own type ('rewards_withdrawal' credit) so the
    // rewards pool is restored and the funded pool is untouched. The
    // ZPRWWDREF- prefix is replay-safe against the hold debit.
    await creditWallet(
      {
        userId: withdrawal.user_id,
        amountKobo: withdrawal.amount_kobo,
        type: "rewards_withdrawal",
        reference: `${REWARDS_WITHDRAWAL_REFUND_PREFIX}${withdrawalId}`,
        metadata: { kind: "rewards_withdrawal_refund", withdrawalId },
      },
      nativeDB,
    )
  } else {
    await refundWallet(
      {
        userId: withdrawal.user_id,
        amountKobo: withdrawal.amount_kobo,
        reference: `ZPWDREF-${withdrawalId}`,
      },
      nativeDB,
    )
  }

  await d1Query(
    `UPDATE withdrawals SET status = 'rejected', rejection_reason = ?, processed_by = ?, processed_at = datetime('now') WHERE id = ?`,
    [reason, adminUserId, withdrawalId],
    nativeDB,
  )
}

export interface CancelAmbassadorPayoutResult {
  success: boolean
  message: string
}

/**
 * USER-initiated cancel of their OWN pending ambassador payout — lets
 * an ambassador who asked for a cash-out change their mind and get the
 * held amount back into spendable wallet balance right away, instead
 * of waiting on an admin to reject it. Same credit-back mechanics as
 * the ambassador branch of rejectWithdrawal (restore the AMBASSADOR
 * pool specifically, via an 'ambassador_commission' credit, not a
 * plain refund), with its own ZPAMBWDCNL- reference prefix so it can
 * never collide with — and stays independently replay-safe from — an
 * admin rejection's ZPAMBWDREF- credit on the same withdrawal id.
 *
 * Scoped to:
 *   - this withdrawal id belongs to this user (no cross-user cancel),
 *   - status is still 'pending' (an approved/paid/rejected row is
 *     already past the point where cancelling makes sense),
 *   - it is actually an ambassador payout (isAmbassadorPayoutWithdrawal)
 *     — a regular funded-wallet withdrawal is never cancellable here.
 */
export async function cancelAmbassadorPayout(
  withdrawalId: string,
  userId: string,
  nativeDB?: any,
): Promise<CancelAmbassadorPayoutResult> {
  const result = await d1Query("SELECT * FROM withdrawals WHERE id = ? AND user_id = ?", [withdrawalId, userId], nativeDB)
  const withdrawal = result.results?.[0]
  if (!withdrawal) return { success: false, message: "Payout request not found" }
  if (withdrawal.status !== "pending") {
    return { success: false, message: "Only a payout that is still pending can be cancelled" }
  }
  if (!(await isAmbassadorPayoutWithdrawal(withdrawal, nativeDB))) {
    return { success: false, message: "This request is not an ambassador payout" }
  }

  await creditWallet(
    {
      userId,
      amountKobo: withdrawal.amount_kobo,
      type: "ambassador_commission",
      reference: `ZPAMBWDCNL-${withdrawalId}`,
      metadata: { kind: "ambassador_payout_cancel", withdrawalId },
    },
    nativeDB,
  )

  await d1Query(
    `UPDATE withdrawals SET status = 'cancelled', rejection_reason = 'Cancelled by ambassador', processed_at = datetime('now') WHERE id = ?`,
    [withdrawalId],
    nativeDB,
  )

  return { success: true, message: "Payout request cancelled. The amount is back in your spendable wallet balance." }
}

/** Admin marks a withdrawal as paid manually (bank transfer sent by hand). */
export async function markWithdrawalPaidManually(
  withdrawalId: string,
  proofUrl: string | null,
  adminUserId: string,
  nativeDB?: any,
): Promise<void> {
  await d1Query(
    `UPDATE withdrawals SET status = 'paid', payout_method = 'manual', proof_url = ?, processed_by = ?, processed_at = datetime('now') WHERE id = ?`,
    [proofUrl, adminUserId, withdrawalId],
    nativeDB,
  )
}

/** Admin marks a withdrawal as approved and en route via an automated provider transfer. */
export async function markWithdrawalApprovedAutomated(
  withdrawalId: string,
  payoutMethod: "korapay" | "paystack",
  providerTransferReference: string,
  adminUserId: string,
  nativeDB?: any,
): Promise<void> {
  await d1Query(
    `UPDATE withdrawals SET status = 'approved', payout_method = ?, provider_transfer_reference = ?, processed_by = ?, processed_at = datetime('now') WHERE id = ?`,
    [payoutMethod, providerTransferReference, adminUserId, withdrawalId],
    nativeDB,
  )
}

export async function getConfiguredPayoutMethod(nativeDB?: any): Promise<"manual" | "automatic"> {
  const value = await getSetting("withdrawal_payout_method", nativeDB)
  return value === "automatic" ? "automatic" : "manual"
}

// ── Per-source classification SQL + user-side history ────────────────

/**
 * SQL fragment classifying a withdrawals row (aliased `alias`, default
 * "w") into its pool: 'ambassador_earnings' | 'a2c_earnings' |
 * 'rewards_earnings' | 'funded'. Prefers the source_type column when
 * the deployed table has it, falls back to the schema-independent
 * ZPAMBWD-/ZPA2CWD-/ZPRWWD- ledger reference EXISTS checks for rows
 * written before the column existed. The prefixes are compile-time
 * constants, never user input, so inlining them is safe; pass
 * hasSourceColumn=false for tables built before source_type existed
 * (getWithdrawalsColumns decides, cached per isolate).
 */
export function withdrawalSourceSql(alias = "w", hasSourceColumn: boolean): string {
  const sourceExpr = (value: string, prefix: string) => {
    const column = hasSourceColumn ? `${alias}.source_type = '${value}' OR ` : ""
    return `(${column}EXISTS (SELECT 1 FROM wallet_transactions wt WHERE wt.reference = '${prefix}' || ${alias}.id))`
  }
  return `CASE
    WHEN ${sourceExpr("ambassador_earnings", AMBASSADOR_PAYOUT_REFERENCE_PREFIX)} THEN 'ambassador_earnings'
    WHEN ${sourceExpr("a2c_earnings", A2C_WITHDRAWAL_REFERENCE_PREFIX)} THEN 'a2c_earnings'
    WHEN ${sourceExpr("rewards_earnings", REWARDS_WITHDRAWAL_REFERENCE_PREFIX)} THEN 'rewards_earnings'
    ELSE 'funded'
  END`
}

export interface WithdrawalListItem {
  id: string
  amount_kobo: number
  fee_kobo: number
  net_amount_kobo: number
  bank_name: string
  account_number: string
  account_name: string
  status: string
  rejection_reason: string | null
  created_at: string
  source: WithdrawalSource
}

/**
 * A user's own withdrawal requests filtered to one pool, newest first.
 * Used by the A2C and Rewards wallet cards so each card shows the
 * history of ITS cash-outs, not every withdrawal the user ever made.
 */
export async function listWithdrawalsBySource(
  userId: string,
  source: WithdrawalSource,
  limit = 10,
  nativeDB?: any,
): Promise<WithdrawalListItem[]> {
  const columns = await getWithdrawalsColumns(nativeDB)
  const sourceExpr = withdrawalSourceSql("w", columns.includes("source_type"))
  const result = await d1Query(
    `SELECT w.id, w.amount_kobo, w.fee_kobo, w.net_amount_kobo, w.bank_name, w.account_number, w.account_name,
            w.status, w.rejection_reason, w.created_at, ${sourceExpr} AS source
       FROM withdrawals w
      WHERE w.user_id = ? AND ${sourceExpr} = ?
      ORDER BY w.created_at DESC
      LIMIT ?`,
    [userId, source, limit],
    nativeDB,
  )
  return (result.results ?? []) as WithdrawalListItem[]
}
