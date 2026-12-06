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
// completed debit EXCEPT ambassador payout holds (reference
// ZPAMBWD-*). The exclusion is computed from the withdrawals table
// itself (tagged rows, joined on the ledger reference) rather than a
// LIKE on wallet references, so it stays exact even after the wallet_tx
// retention job archives old ledger rows — withdrawals rows are never
// archived. Rejected ambassador payouts keep their debit excluded
// (their refund re-enters as an ambassador-type credit, never a
// 'funding' credit, so the funded pool is untouched by the whole
// round trip).

import { randomUUID } from "crypto"
import { d1Query } from "@/lib/d1"
import { getWalletBalance, debitWallet, refundWallet, creditWallet } from "@/src/services/wallet"
import { findMatchingFundingSource } from "@/src/services/fundingSource"
import { getSettingNumber, getSetting } from "@/src/services/siteSettings"
import { checkPinWithLimit } from "@/src/services/pinGuard"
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

export async function getWithdrawableBalance(userId: string, nativeDB?: any): Promise<number> {
  const [currentBalance, creditSums, debitSum, rollup, ambassadorHoldTotal] = await Promise.all([
    getWalletBalance(userId, nativeDB),
    d1Query(
      `SELECT type, COALESCE(SUM(amount_kobo), 0) AS total FROM wallet_transactions
       WHERE user_id = ? AND direction = 'credit' AND status = 'completed'
       GROUP BY type`,
      [userId],
      nativeDB,
    ),
    d1Query(
      `SELECT COALESCE(SUM(amount_kobo), 0) AS total FROM wallet_transactions
       WHERE user_id = ? AND direction = 'debit' AND status = 'completed'`,
      [userId],
      nativeDB,
    ),
    // Totals of wallet_transactions rows the retention job has already
    // archived to R2 and deleted from D1. Without adding these back, old
    // funding credits would vanish from this sum while recent debits stay,
    // wrongly shrinking what the user can withdraw.
    d1Query(
      `SELECT funding_credits_kobo, total_debits_kobo FROM wallet_ledger_rollup WHERE user_id = ?`,
      [userId],
      nativeDB,
    ),
    // Every ambassador payout hold this user has EVER requested,
    // identified by the ZPAMBWD- ledger tag (schema-independent — no
    // dependency on the optional source_type column). These holds are
    // the ambassador pool's money, not the deposits': subtracting them
    // out below keeps a payout from eating into refundable funds.
    d1Query(
      `SELECT COALESCE(SUM(w.amount_kobo), 0) AS total
         FROM withdrawals w
        WHERE w.user_id = ?
          AND EXISTS (SELECT 1 FROM wallet_transactions wt WHERE wt.reference = ? || w.id)`,
      [userId, AMBASSADOR_PAYOUT_REFERENCE_PREFIX],
      nativeDB,
    ),
  ])

  const credits: Record<string, number> = {}
  for (const row of creditSums.results ?? []) credits[row.type] = row.total

  const archived = rollup.results?.[0]
  const withdrawableCredits = (credits.funding ?? 0) + (Number(archived?.funding_credits_kobo) || 0)
  const totalDebits =
    (debitSum.results?.[0]?.total ?? 0) + (Number(archived?.total_debits_kobo) || 0) - (ambassadorHoldTotal.results?.[0]?.total ?? 0)

  const withdrawable = withdrawableCredits - totalDebits
  // Never report more than the actual current balance (a safety clamp
  // in case of any rounding/edge-case drift) and never negative.
  return Math.max(0, Math.min(withdrawable, currentBalance))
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
  source: "funded" | "ambassador_earnings",
  nativeDB?: any,
): Promise<WithdrawalRequestResult> {
  const isAmbassador = source === "ambassador_earnings"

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

  const minAmount = await getSettingNumber("withdrawal_min_amount_kobo", 100000, nativeDB)
  if (params.amountKobo < minAmount) {
    return { success: false, message: `Minimum amount is ₦${(minAmount / 100).toLocaleString()}` }
  }

  const withdrawable = isAmbassador
    ? await getAmbassadorWithdrawableBalance(params.userId, nativeDB)
    : await getWithdrawableBalance(params.userId, nativeDB)
  if (params.amountKobo > withdrawable) {
    return {
      success: false,
      message: isAmbassador
        ? `You can withdraw up to ₦${(withdrawable / 100).toLocaleString()} of your ambassador earnings right now.`
        : `You can refund up to ₦${(withdrawable / 100).toLocaleString()}. Cashback and referral bonus can't be refunded, they can only be used for purchases.`,
    }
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

  const feeKobo = await getSettingNumber("withdrawal_fee_kobo", 0, nativeDB)
  const netAmountKobo = Math.max(0, params.amountKobo - feeKobo)

  // Deduct immediately (held pending admin processing) — same pattern
  // Zamorax Marketplace uses for seller withdrawals. Ambassador holds
  // get their own ledger type and ZPAMBWD- reference prefix so every
  // pool math and admin view can tell them apart without depending on
  // the optional source_type column.
  const withdrawalId = randomUUID()
  const debit = await debitWallet(
    {
      userId: params.userId,
      amountKobo: params.amountKobo,
      type: isAmbassador ? "ambassador_payout" : "admin_adjustment", // ledger type; withdrawals table is the real record
      reference: isAmbassador ? `${AMBASSADOR_PAYOUT_REFERENCE_PREFIX}${withdrawalId}` : `ZPWD-${withdrawalId}`,
      metadata: { kind: isAmbassador ? "ambassador_withdrawal_request" : "withdrawal_request", withdrawalId, source },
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

  await d1Query(
    `INSERT INTO withdrawals
      ${columnList}
     VALUES (${rowValues.map(() => "?").join(", ")})`,
    rowValues,
    nativeDB,
  )

  return {
    success: true,
    withdrawalId,
    message: isAmbassador
      ? "Payout request submitted. You'll be notified once it's processed."
      : "Refund request submitted. You'll be notified once it's processed.",
  }
}

/** Admin rejects a withdrawal — refunds the held amount back to the wallet. */
export async function rejectWithdrawal(
  withdrawalId: string,
  reason: string,
  adminUserId: string,
  nativeDB?: any,
): Promise<void> {
  const result = await d1Query("SELECT * FROM withdrawals WHERE id = ?", [withdrawalId], nativeDB)
  const withdrawal = result.results?.[0]
  if (!withdrawal || withdrawal.status !== "pending") return

  if (await isAmbassadorPayoutWithdrawal(withdrawal, nativeDB)) {
    // Ambassador payout hold — restore the AMBASSADOR pool, not just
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
