// src/services/ambassador.ts
// Service abstraction layer — Ambassador Program (v1).
//
// ADDITIVE on top of the existing flat-bonus referral system (see
// referral.ts): every user keeps their referral_code and the flat
// first-purchase bonus, awarded exactly as before. "Ambassador" is an
// approved, elevated tier a user APPLIES for (status flows pending ->
// approved | rejected, approved <-> suspended). Approval unlocks:
//
//   (a) ongoing % commission on their referred users' purchases,
//       auto-credited to the wallet at purchase time (this file);
//   (b) monthly volume tier bonuses (ambassador_tiers, paid by
//       runMonthlyAmbassadorTierPayouts — admin-triggered, like the
//       weekend bonus);
//   (c) withdrawal of those specific earnings as real cash through the
//       EXISTING withdrawals flow (see requestAmbassadorWithdrawal in
//       withdrawals.ts) — plain referral bonus stays spend-only.
//
// POOL MATH (why getAmbassadorWithdrawableBalance looks the way it
// does): the wallet is one shared balance; there are no per-bucket
// columns to keep in lockstep (the reasoning in withdrawals.ts' header
// applies verbatim here). The ambassador pool is scoped ledger math,
// exactly parallel to getWithdrawableBalance, just over a different
// credit set:
//
//   ambassador pool = credits of type ambassador_commission /
//                     ambassador_tier_bonus  (live + archived)
//                     minus ALL completed debits (live + archived)
//                     EXCEPT other pools' holds
//   clamped to [0, current balance]
//
// Subtracting all shared-balance debits (purchases, upgrades, admin
// adjustments, this pool's own payout holds) is deliberate and matches
// how the funded pool already treats cashback/referral bonus: every
// debit reduces every withdrawable pool, so no naira can ever be
// withdrawn twice across pools. The balance clamp handles the reverse
// order (commission earned, then everything spent). But debits that
// belong to a DIFFERENT pool are excluded - an A2C withdrawal hold
// ('a2c_credit'), a rewards withdrawal hold ('rewards_withdrawal'),
// and a funded withdrawal hold (ZPWD- reference) are never ambassador
// money, and subtracting them would permanently deflate this pool
// (their rejection refunds ride their own pool's credit types, which
// this math does not count). The exclusions are computed from the live
// ledger by type/prefix and from pool_wallet_rollup for archived rows
// (migrations/2026-12-pools.sql), so they survive the wallet_tx
// retention job cleaning old ledger rows. Archived credits are
// restored from ambassador_wallet_credits_rollup (folded by the same
// job BEFORE it deletes old wallet_transactions rows), and archived
// debits come from wallet_ledger_rollup.total_debits_kobo - so the
// math is stable no matter how much the retention jobs have cleaned.
//
// Rejected applicants can ALWAYS re-apply: applyForAmbassador
// overwrites a 'rejected' row back to 'pending' with the fresh
// answers. Only pending/approved/suspended block a new application.

import { randomUUID } from "crypto"
import { d1Query } from "@/lib/d1"
import { creditWallet, getWalletBalance } from "@/src/services/wallet"
import { getSettingNumber } from "@/src/services/siteSettings"
import { isFeatureEnabled } from "@/src/services/config"
import { AMBASSADOR_AUDIENCE_RANGES } from "@/constants/ambassador"

// Reference prefix burned into the wallet LEDGER for ambassador payout
// debits (the withdrawals TABLE row is tagged with source_type =
// 'ambassador_earnings' when that column exists — see §8 of
// migrations/2026-12-ambassadors.sql for why it might not). Matching
// this prefix is the schema-independent way to identify an ambassador
// payout, both for admin display and for the rejection refund below.
export const AMBASSADOR_PAYOUT_REFERENCE_PREFIX = "ZPAMBWD-"

export type AmbassadorStatus = "pending" | "approved" | "rejected" | "suspended"

export interface AmbassadorRow {
  id: string
  user_id: string
  status: AmbassadorStatus
  application: string
  rejection_reason: string | null
  flat_bonus_kobo_override: number | null
  commission_pct_override: number | null
  can_withdraw: number
  reviewed_by: string | null
  reviewed_at: string | null
  created_at: string
  updated_at: string
}

// Mirrors wallet.ts' private isUniqueViolation — D1 surfaces constraint
// errors as messages, the HTTP path has no error `code`.
function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "")
  return /unique|constraint/i.test(msg)
}

/** SQLite datetime('now') strings are UTC 'YYYY-MM-DD HH:MM:SS'. */
function sqliteUtcToMs(value: unknown): number {
  if (typeof value !== "string" || !value) return NaN
  return Date.parse(`${value.replace(" ", "T")}Z`)
}

/** Current UTC month as the canonical 'YYYY-MM' period key. */
export function currentPeriodKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7)
}

function isValidPeriod(period: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(period)
}

// ── Lookups ──────────────────────────────────────────────────────────

/** The user's ambassadors row, whatever its status (null = never applied). */
export async function getAmbassadorRecord(userId: string, nativeDB?: any): Promise<AmbassadorRow | null> {
  const result = await d1Query("SELECT * FROM ambassadors WHERE user_id = ?", [userId], nativeDB)
  return (result.results?.[0] as AmbassadorRow) ?? null
}

/** Only rows with status='approved'. Suspended ambassadors earn nothing. */
export async function getApprovedAmbassador(userId: string, nativeDB?: any): Promise<AmbassadorRow | null> {
  const result = await d1Query("SELECT * FROM ambassadors WHERE user_id = ? AND status = 'approved'", [userId], nativeDB)
  return (result.results?.[0] as AmbassadorRow) ?? null
}

/**
 * Effective rates for an ambassador: their personal overrides when set
 * (0 is a meaningful override — it switches the component OFF for that
 * ambassador), otherwise the platform defaults from site_settings.
 */
export async function getEffectiveAmbassadorRates(
  ambassador: Pick<AmbassadorRow, "commission_pct_override" | "flat_bonus_kobo_override">,
  nativeDB?: any,
): Promise<{ commissionPct: number; flatBonusKobo: number }> {
  const commissionPct =
    ambassador.commission_pct_override ?? (await getSettingNumber("ambassador_commission_pct", 2.5, nativeDB))
  const flatBonusKobo =
    ambassador.flat_bonus_kobo_override ?? (await getSettingNumber("ambassador_flat_bonus_kobo", 20000, nativeDB))
  return { commissionPct, flatBonusKobo }
}

/**
 * Referrals brought by this ambassador that QUALIFIED (referred user
 * completed their first successful purchase, same definition the flat
 * bonus uses) with awarded_at inside the 'YYYY-MM' period.
 */
export async function countQualifyingReferrals(ambassadorUserId: string, period: string, nativeDB?: any): Promise<number> {
  const result = await d1Query(
    "SELECT COUNT(*) AS count FROM referrals WHERE referrer_user_id = ? AND bonus_awarded = 1 AND awarded_at LIKE ?",
    [ambassadorUserId, `${period}%`],
    nativeDB,
  )
  return result.results?.[0]?.count ?? 0
}

// ── Application ──────────────────────────────────────────────────────

export interface AmbassadorApplicationAnswers {
  fullName: string
  phone: string
  motivation: string
  promotionMethods: string[]
  promotionOther: string | null
  primaryHandle: string | null
  audienceRange: string
  referredBefore: boolean
  payoutBank: { bankName: string; accountNumber: string; accountName: string }
  socialHandles: { instagram: string | null; twitter: string | null; tiktok: string | null; facebook: string | null }
  agreed: boolean
}

export interface ApplyResult {
  success: boolean
  message: string
  status?: AmbassadorStatus
}

/**
 * Validates the raw form payload from /api/ambassador/apply. Throws an
 * Error with a user-facing message on the first problem found; returns
 * the normalized answers otherwise. The bank fields are validated to
 * the same NUBAN shape the funding-source/withdrawal forms use, so the
 * stored payout account ties cleanly into the withdrawal flow later
 * (the actual payout still goes through requestAmbassadorWithdrawal's
 * funding-source guardrail).
 */
export function validateAmbassadorApplication(raw: unknown): AmbassadorApplicationAnswers {
  const body = (raw ?? {}) as Record<string, any>
  const fail = (message: string): never => {
    throw new Error(message)
  }
  const str = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "")

  const fullName = str(body.fullName, 120)
  if (!fullName) fail("Your full name is required")

  const phone = str(body.phone, 30)
  if (!phone || !/^[0-9+\-\s()]{7,20}$/.test(phone)) fail("A valid phone number is required")

  const motivation = str(body.motivation, 2000)
  if (motivation.length < 30) fail("Please tell us why you want to become an Ambassador (at least 30 characters)")

  const promotionMethods: string[] = Array.isArray(body.promotionMethods) ? body.promotionMethods : []
  if (promotionMethods.length === 0) fail("Select at least one way you plan to promote ZamoraxPay")

  const promotionOther: string | null = str(body.promotionOther, 200) || null
  if (promotionMethods.includes("other") && !promotionOther) {
    fail("Please describe your 'Other' promotion method")
  }

  const primaryHandle = str(body.primaryHandle, 200) || null

  const audienceRange = str(body.audienceRange, 20)
  if (!AMBASSADOR_AUDIENCE_RANGES.includes(audienceRange as any)) fail("Select your estimated audience size")

  const referredBefore = body.referredBefore === true || body.referredBefore === "yes"

  const bank = (body.payoutBank ?? {}) as Record<string, any>
  const bankName = str(bank.bankName, 120)
  const accountNumber = str(bank.accountNumber, 20)
  const accountName = str(bank.accountName, 120)
  if (!bankName) fail("Your payout bank name is required")
  if (!/^\d{10}$/.test(accountNumber)) fail("Your payout account number must be the 10-digit NUBAN")
  if (!accountName) fail("The account name on your payout account is required")

  const social = (body.socialHandles ?? {}) as Record<string, any>
  const socialHandles = {
    instagram: str(social.instagram, 100) || null,
    twitter: str(social.twitter, 100) || null,
    tiktok: str(social.tiktok, 100) || null,
    facebook: str(social.facebook, 100) || null,
  }

  if (body.agreed !== true) fail("You must accept the ambassador terms to apply")

  return {
    fullName,
    phone,
    motivation,
    promotionMethods,
    promotionOther,
    primaryHandle,
    audienceRange,
    referredBefore,
    payoutBank: { bankName, accountNumber, accountName },
    socialHandles,
    agreed: true,
  }
}

/**
 * Submit (or re-submit) an ambassador application.
 *
 * Duplicate policy: pending, approved and suspended statuses block a
 * new application (the admin must act first). A REJECTED applicant can
 * always re-apply — the existing row is overwritten back to 'pending'
 * with the fresh answers (user_id is UNIQUE, so there is exactly one
 * row per user, ever). No row at all means a plain INSERT; a concurrent
 * double-submit loses the race on that same UNIQUE constraint and is
 * reported as "already applied" instead of throwing.
 */
export async function applyForAmbassador(
  userId: string,
  answers: AmbassadorApplicationAnswers,
  nativeDB?: any,
): Promise<ApplyResult> {
  if (!(await isFeatureEnabled("ambassador_program", nativeDB))) {
    return { success: false, message: "The Ambassador Program is not accepting applications right now." }
  }

  const existing = await getAmbassadorRecord(userId, nativeDB)
  if (existing && existing.status !== "rejected") {
    return {
      success: false,
      message:
        existing.status === "pending"
          ? "You already have an application under review."
          : existing.status === "approved"
            ? "You are already an approved ambassador."
            : "Your ambassador access is currently suspended. Contact support.",
      status: existing.status,
    }
  }

  const applicationJson = JSON.stringify(answers)

  if (existing) {
    // Re-application after rejection: reset the row, keep the same id
    // so any history keyed on it stays coherent.
    await d1Query(
      `UPDATE ambassadors
          SET status = 'pending', application = ?, rejection_reason = NULL,
              reviewed_by = NULL, reviewed_at = NULL, updated_at = datetime('now')
        WHERE id = ?`,
      [applicationJson, existing.id],
      nativeDB,
    )
    return { success: true, message: "Application submitted. We'll review it and let you know.", status: "pending" }
  }

  try {
    await d1Query(
      `INSERT INTO ambassadors (id, user_id, status, application) VALUES (?, ?, 'pending', ?)`,
      [randomUUID(), userId, applicationJson],
      nativeDB,
    )
  } catch (err) {
    if (isUniqueViolation(err)) {
      // Two racing submits — one row won, the applicant is covered.
      return { success: false, message: "You already have an application under review.", status: "pending" }
    }
    throw err
  }
  return { success: true, message: "Application submitted. We'll review it and let you know.", status: "pending" }
}

// ── Admin actions ────────────────────────────────────────────────────

/**
 * Approve or reject a pending (or previously rejected) application.
 * The rejection reason is REQUIRED and shown to the applicant, who can
 * then re-apply at any time.
 */
export async function reviewAmbassadorApplication(
  ambassadorId: string,
  decision: "approved" | "rejected",
  adminUserId: string,
  reason: string | null,
  nativeDB?: any,
): Promise<void> {
  if (decision === "rejected" && !(reason && reason.trim())) {
    throw new Error("A rejection reason is required")
  }
  const existing = await d1Query("SELECT id FROM ambassadors WHERE id = ?", [ambassadorId], nativeDB)
  if (!existing.results?.length) {
    throw new Error("Application not found")
  }
  await d1Query(
    `UPDATE ambassadors
        SET status = ?, rejection_reason = ?, reviewed_by = ?, reviewed_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?`,
    [decision, decision === "rejected" ? reason!.trim() : null, adminUserId, ambassadorId],
    nativeDB,
  )
}

/**
 * Per-ambassador rate overrides. Pass null to CLEAR an override (fall
 * back to the platform defaults), a number to set it. Only provided
 * fields are touched. This adjusts the knobs — it never changes
 * status; use toggleAmbassador for suspend/activate.
 */
export async function setAmbassadorRates(
  ambassadorId: string,
  rates: { flatBonusKoboOverride?: number | null; commissionPctOverride?: number | null; canWithdraw?: boolean },
  nativeDB?: any,
): Promise<void> {
  const sets: string[] = []
  const params: unknown[] = []
  if (rates.flatBonusKoboOverride !== undefined) {
    sets.push("flat_bonus_kobo_override = ?")
    params.push(rates.flatBonusKoboOverride)
  }
  if (rates.commissionPctOverride !== undefined) {
    sets.push("commission_pct_override = ?")
    params.push(rates.commissionPctOverride)
  }
  if (rates.canWithdraw !== undefined) {
    sets.push("can_withdraw = ?")
    params.push(rates.canWithdraw ? 1 : 0)
  }
  if (sets.length === 0) return
  await d1Query(
    `UPDATE ambassadors SET ${sets.join(", ")}, updated_at = datetime('now') WHERE id = ?`,
    [...params, ambassadorId],
    nativeDB,
  )
}

/**
 * Approved <-> suspended toggle. Maps enabled=false to 'suspended'
 * (abuse/fraud hold: earns nothing new, cannot withdraw) and
 * enabled=true back to 'approved'. Pending/rejected rows are rejected
 * here — those states are managed by reviewAmbassadorApplication.
 */
export async function toggleAmbassador(
  ambassadorId: string,
  enabled: boolean,
  nativeDB?: any,
): Promise<{ success: boolean; message: string }> {
  const result = await d1Query(
    `UPDATE ambassadors SET status = ?, updated_at = datetime('now')
      WHERE id = ? AND status IN ('approved', 'suspended')`,
    [enabled ? "approved" : "suspended", ambassadorId],
    nativeDB,
  )
  const changed = (result as any)?.meta?.changes ?? 0
  if (!changed) {
    return { success: false, message: "Only approved or suspended ambassadors can be toggled." }
  }
  return { success: true, message: enabled ? "Ambassador activated." : "Ambassador suspended." }
}

// ── Commission awarding (purchase-success path) ──────────────────────

/**
 * Call this RIGHT BESIDE maybeAwardReferralBonus on every
 * purchase-success path (same pass-through of nativeDB, same
 * non-throwing guarantee). Unlike the flat first-purchase bonus, this
 * pays on EVERY qualifying purchase the referred user makes while
 * their referrer is an approved ambassador:
 *
 *   commission = round(orderAmountKobo * effective_pct / 100)
 *
 * effective_pct = the ambassador's commission_pct_override when set,
 * else the ambassador_commission_pct platform default. The applied
 * rate is snapshotted onto the commission row (pct_applied) so later
 * rate changes never rewrite history.
 *
 * Window: ambassador_commission_window_days counts from the day the
 * referral SIGNED UP (referrals.created_at). 0/empty = forever. A
 * referred user's own purchases before signup cannot exist, so this is
 * the whole story.
 *
 * Free prize deliveries (amount 0) never earn commission, matching the
 * flat bonus's amount_kobo > 0 qualification rule.
 *
 * IDEMPOTENCY: the commission row id is DETERMINISTIC ("amc-<orderId>")
 * and the wallet credit reference is UNIQUE ("ZPAMBCOM-<orderId>"), so
 * purchaseFlow, the reconcile cron, the review-resolve route and
 * orphaned-order recovery can all call this for the same order without
 * ever paying twice. A row left credited=0 by a crash between INSERT
 * and credit is healed on the next call (creditWallet's reference gate
 * makes the re-credit safe), and the retention job only ever deletes
 * CREDITED rows.
 *
 * Never throws — a failure here must not fail the purchase response
 * (same contract as onReferralQualified).
 */
export async function maybeAwardAmbassadorCommission(
  purchasingUserId: string,
  orderId: string,
  orderAmountKobo: number,
  nativeDB?: any,
): Promise<void> {
  try {
    if (!orderId) return
    if (!Number.isFinite(orderAmountKobo) || orderAmountKobo <= 0) return // free prizes never commission
    if (!(await isFeatureEnabled("ambassador_program", nativeDB))) return

    const referralResult = await d1Query(
      "SELECT referrer_user_id, created_at FROM referrals WHERE referred_user_id = ?",
      [purchasingUserId],
      nativeDB,
    )
    const referral = referralResult.results?.[0]
    if (!referral) return // not referred — the overwhelming majority of orders exit here

    const ambassador = await getApprovedAmbassador(referral.referrer_user_id, nativeDB)
    if (!ambassador) return

    const windowDays = await getSettingNumber("ambassador_commission_window_days", 0, nativeDB)
    if (windowDays > 0) {
      const signupMs = sqliteUtcToMs(referral.created_at)
      if (Number.isFinite(signupMs) && Date.now() - signupMs > windowDays * 86_400_000) return
    }

    const { commissionPct } = await getEffectiveAmbassadorRates(ambassador, nativeDB)
    if (!(commissionPct > 0)) return
    const commissionKobo = Math.round((orderAmountKobo * commissionPct) / 100)
    if (commissionKobo <= 0) return

    const commissionId = `amc-${orderId}`
    const reference = `ZPAMBCOM-${orderId}`

    const existing = await d1Query(
      "SELECT id, credited FROM ambassador_commissions WHERE id = ?",
      [commissionId],
      nativeDB,
    )
    if (existing.results?.[0]?.credited) return // already paid for this order

    if (!existing.results?.length) {
      try {
        await d1Query(
          `INSERT INTO ambassador_commissions
            (id, ambassador_user_id, referred_user_id, order_id, amount_kobo, pct_applied)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [commissionId, ambassador.user_id, purchasingUserId, orderId, commissionKobo, commissionPct],
          nativeDB,
        )
      } catch (err) {
        if (isUniqueViolation(err)) return // a racing path is paying this exact order — let it
        throw err
      }
    }

    // UNIQUE(reference) makes a double credit impossible even if two
    // paths raced past the row check above.
    await creditWallet(
      {
        userId: ambassador.user_id,
        amountKobo: commissionKobo,
        type: "ambassador_commission",
        reference,
        relatedOrderId: orderId,
        metadata: { kind: "ambassador_commission", commissionId, referredUserId: purchasingUserId, pctApplied: commissionPct },
      },
      nativeDB,
    )

    await d1Query(
      "UPDATE ambassador_commissions SET credited = 1, credited_at = datetime('now') WHERE id = ? AND credited = 0",
      [commissionId],
      nativeDB,
    )
  } catch (err) {
    console.error("[ambassador] commission award failed:", purchasingUserId, orderId, err)
  }
}

// ── Monthly tier payouts ─────────────────────────────────────────────

export interface AmbassadorTierPayoutRunResult {
  ran: boolean
  reason?: string
  period: string
  paidCount: number
  skippedCount: number
  totalKobo: number
  details: Array<{ ambassadorUserId: string; tierLabel: string; bonusKobo: number; qualifyingReferrals: number }>
}

/**
 * Pay every enabled ambassador tier whose referral threshold was met
 * in `period` ('YYYY-MM'). "Qualifying referral" = the referred user
 * completed their first successful purchase (bonus_awarded = 1) with
 * awarded_at in the period — the same conversion moment the flat bonus
 * keys off.
 *
 * Every tier whose threshold is met pays (a user with 12 referrals on
 * Bronze@5 and Silver@10 earns both) — the UNIQUE(ambassador, tier,
 * period) rows exist precisely because more than one tier can land in
 * a month.
 *
 * IDEMPOTENCY, in order: creditWallet's UNIQUE reference
 * ("ZPAMBTIER-<user>-<tier>-<period>") makes the credit itself
 * replay-safe; the ambassador_tier_payouts INSERT is then guarded by
 * UNIQUE(ambassador_user_id, tier_id, period), so re-running the job
 * (double-click, cron retry, catch-up after an error) can never
 * double-pay. Credit-first ordering means a crash between the two
 * statements self-heals on the next run: the credit no-ops, the row
 * insert lands.
 */
export async function runMonthlyAmbassadorTierPayouts(period: string, nativeDB?: any): Promise<AmbassadorTierPayoutRunResult> {
  const empty = { period, paidCount: 0, skippedCount: 0, totalKobo: 0, details: [] as AmbassadorTierPayoutRunResult["details"] }
  if (!isValidPeriod(period)) return { ran: false, reason: "Period must be YYYY-MM", ...empty }
  if (!(await isFeatureEnabled("ambassador_program", nativeDB))) {
    return { ran: false, reason: "The Ambassador Program is disabled", ...empty }
  }

  const tiersResult = await d1Query(
    "SELECT * FROM ambassador_tiers WHERE is_enabled = 1 ORDER BY min_referrals_per_month ASC",
    [],
    nativeDB,
  )
  const tiers = tiersResult.results ?? []
  if (tiers.length === 0) return { ran: false, reason: "No ambassador tiers are configured", ...empty }

  const ambassadorsResult = await d1Query("SELECT user_id FROM ambassadors WHERE status = 'approved'", [], nativeDB)
  const ambassadors: Array<{ user_id: string }> = ambassadorsResult.results ?? []

  let paidCount = 0
  let skippedCount = 0
  let totalKobo = 0
  const details: AmbassadorTierPayoutRunResult["details"] = []

  for (const amb of ambassadors) {
    const qualifying = await countQualifyingReferrals(amb.user_id, period, nativeDB)
    for (const tier of tiers) {
      if (qualifying < tier.min_referrals_per_month) continue

      const reference = `ZPAMBTIER-${amb.user_id}-${tier.id}-${period}`
      // Credit first (idempotent), then claim the payout row. A UNIQUE
      // failure here means this tier was already paid this month —
      // count it as skipped, never as an error.
      await creditWallet(
        {
          userId: amb.user_id,
          amountKobo: tier.bonus_kobo,
          type: "ambassador_tier_bonus",
          reference,
          metadata: { kind: "ambassador_tier_bonus", tierId: tier.id, tierLabel: tier.label, period, qualifyingReferrals: qualifying },
        },
        nativeDB,
      )
      try {
        await d1Query(
          `INSERT INTO ambassador_tier_payouts (id, ambassador_user_id, tier_id, period, bonus_kobo)
           VALUES (?, ?, ?, ?, ?)`,
          [randomUUID(), amb.user_id, tier.id, period, tier.bonus_kobo],
          nativeDB,
        )
      } catch (err) {
        if (isUniqueViolation(err)) {
          skippedCount++
          continue
        }
        throw err
      }
      paidCount++
      totalKobo += tier.bonus_kobo
      details.push({ ambassadorUserId: amb.user_id, tierLabel: tier.label, bonusKobo: tier.bonus_kobo, qualifyingReferrals: qualifying })
    }
  }

  return { ran: true, period, paidCount, skippedCount, totalKobo, details }
}

// ── Withdrawable balance (ambassador pool) ───────────────────────────

/**
 * The ambassador earnings pool, computed exactly like
 * getWithdrawableBalance but over credits of type
 * 'ambassador_commission'/'ambassador_tier_bonus' (see the POOL MATH
 * note at the top of this file). Gated: 0 unless the user is an
 * APPROVED ambassador with can_withdraw = 1.
 */
export async function getAmbassadorWithdrawableBalance(userId: string, nativeDB?: any): Promise<number> {
  const ambassador = await getApprovedAmbassador(userId, nativeDB)
  if (!ambassador || !ambassador.can_withdraw) return 0

  const [currentBalance, creditSum, debitSum, ledgerRollup, ambassadorRollup, poolRollup] = await Promise.all([
    getWalletBalance(userId, nativeDB),
    d1Query(
      `SELECT COALESCE(SUM(amount_kobo), 0) AS total FROM wallet_transactions
       WHERE user_id = ? AND direction = 'credit' AND status = 'completed'
         AND type IN ('ambassador_commission', 'ambassador_tier_bonus')`,
      [userId],
      nativeDB,
    ),
    // Every completed debit EXCEPT other pools' holds: A2C withdrawal
    // holds/transfers ('a2c_credit'), rewards withdrawal holds
    // ('rewards_withdrawal'), and funded withdrawal holds (ZPWD-
    // reference). Those are never ambassador money; see the POOL MATH
    // note above for why they must not deflate this pool.
    d1Query(
      `SELECT COALESCE(SUM(amount_kobo), 0) AS total FROM wallet_transactions
       WHERE user_id = ? AND direction = 'debit' AND status = 'completed'
         AND type NOT IN ('a2c_credit', 'rewards_withdrawal')
         AND (type != 'admin_adjustment' OR reference NOT LIKE 'ZPWD-%')`,
      [userId],
      nativeDB,
    ),
    // Debits the wallet_tx retention job already archived - WITHOUT
    // adding these back the pool would grow when old debits vanish.
    d1Query(`SELECT total_debits_kobo FROM wallet_ledger_rollup WHERE user_id = ?`, [userId], nativeDB),
    // Ambassador-type credits the wallet_tx retention job already
    // archived (folded via ambassador_wallet_credits_rollup_apply) -
    // WITHOUT these the pool would shrink as old commission credits
    // are cleaned up.
    d1Query(`SELECT ambassador_credits_kobo FROM ambassador_wallet_credits_rollup WHERE user_id = ?`, [userId], nativeDB),
    // Archived amounts of the OTHER pools' holds (folded via
    // pool_wallet_rollup_apply before their ledger rows were deleted),
    // so the exclusions above keep working after cleanup.
    d1Query(
      `SELECT a2c_debits_kobo, rewards_debits_kobo, funded_holds_kobo FROM pool_wallet_rollup WHERE user_id = ?`,
      [userId],
      nativeDB,
    ),
  ])

  const archivedDebits = Number(ledgerRollup.results?.[0]?.total_debits_kobo) || 0
  const archivedCredits = Number(ambassadorRollup.results?.[0]?.ambassador_credits_kobo) || 0
  const archivedPool = poolRollup.results?.[0] ?? {}
  const archivedForeignHolds =
    (Number(archivedPool.a2c_debits_kobo) || 0) + (Number(archivedPool.rewards_debits_kobo) || 0) + (Number(archivedPool.funded_holds_kobo) || 0)

  const ambassadorCredits = (creditSum.results?.[0]?.total ?? 0) + archivedCredits
  const totalDebits = (debitSum.results?.[0]?.total ?? 0) + archivedDebits - archivedForeignHolds

  const withdrawable = ambassadorCredits - totalDebits
  // Same safety clamp as getWithdrawableBalance: never more than the
  // actual current balance, never negative.
  return Math.max(0, Math.min(withdrawable, currentBalance))
}

/**
 * True when a withdrawals TABLE row is an ambassador payout. Prefers
 * the source_type column value when the deployed schema has it, and
 * falls back to the ZPAMBWD- ledger tag which exists on every schema.
 */
export async function isAmbassadorPayoutWithdrawal(withdrawal: { id: string; source_type?: string | null }, nativeDB?: any): Promise<boolean> {
  if (withdrawal.source_type === "ambassador_earnings") return true
  const result = await d1Query(
    "SELECT 1 AS hit FROM wallet_transactions WHERE reference = ? LIMIT 1",
    [`${AMBASSADOR_PAYOUT_REFERENCE_PREFIX}${withdrawal.id}`],
    nativeDB,
  )
  return (result.results?.length ?? 0) > 0
}

// ── Dashboard data ───────────────────────────────────────────────────

export interface AmbassadorPayoutRow {
  id: string
  amount_kobo: number
  net_amount_kobo: number
  status: string
  bank_name: string
  account_number: string
  created_at: string
  rejection_reason: string | null
}

export interface AmbassadorDashboardData {
  commissionPct: number
  flatBonusKobo: number
  referralsThisMonth: number
  reachedTier: { label: string; minReferrals: number; bonusKobo: number } | null
  nextTier: { label: string; minReferrals: number; bonusKobo: number } | null
  commissionEarnedTotalKobo: number
  commissionEarnedThisMonthKobo: number
  tierBonusesTotalKobo: number
  tierBonusesThisMonthKobo: number
  withdrawableKobo: number
  payouts: AmbassadorPayoutRow[]
}

/**
 * Everything /ambassador/dashboard renders for an APPROVED ambassador.
 * Lifetime commission reads live ambassador_commissions rows PLUS the
 * ambassador_commission_rollup totals, so the retention job archiving
 * old commission rows never makes the number shrink.
 */
export async function getAmbassadorDashboardData(userId: string, nativeDB?: any): Promise<AmbassadorDashboardData> {
  const period = currentPeriodKey()

  const [ambassador, referralsThisMonth, tiersResult, commissionTotal, commissionMonth, tierTotal, tierMonth, withdrawable, payouts] =
    await Promise.all([
      getAmbassadorRecord(userId, nativeDB),
      countQualifyingReferrals(userId, period, nativeDB),
      d1Query("SELECT * FROM ambassador_tiers WHERE is_enabled = 1 ORDER BY min_referrals_per_month ASC", [], nativeDB),
      d1Query(
        `SELECT COALESCE(SUM(amount_kobo), 0) AS total FROM ambassador_commissions WHERE ambassador_user_id = ? AND credited = 1`,
        [userId],
        nativeDB,
      ),
      d1Query(
        `SELECT COALESCE(SUM(amount_kobo), 0) AS total FROM ambassador_commissions
         WHERE ambassador_user_id = ? AND credited = 1 AND created_at LIKE ?`,
        [userId, `${period}%`],
        nativeDB,
      ),
      d1Query(`SELECT COALESCE(SUM(bonus_kobo), 0) AS total FROM ambassador_tier_payouts WHERE ambassador_user_id = ?`, [userId], nativeDB),
      d1Query(
        `SELECT COALESCE(SUM(bonus_kobo), 0) AS total FROM ambassador_tier_payouts WHERE ambassador_user_id = ? AND period = ?`,
        [userId, period],
        nativeDB,
      ),
      getAmbassadorWithdrawableBalance(userId, nativeDB),
      d1Query(
        `SELECT w.id, w.amount_kobo, w.net_amount_kobo, w.status, w.bank_name, w.account_number, w.created_at, w.rejection_reason
           FROM withdrawals w
          WHERE w.user_id = ?
            AND EXISTS (SELECT 1 FROM wallet_transactions wt WHERE wt.reference = ? || w.id)
          ORDER BY w.created_at DESC
          LIMIT 20`,
        [userId, AMBASSADOR_PAYOUT_REFERENCE_PREFIX],
        nativeDB,
      ),
    ])

  const tiers = (tiersResult.results ?? []) as Array<{ label: string; min_referrals_per_month: number; bonus_kobo: number }>
  const reached = [...tiers].reverse().find((t) => referralsThisMonth >= t.min_referrals_per_month) ?? null
  const next = tiers.find((t) => referralsThisMonth < t.min_referrals_per_month) ?? null

  // Rates come from the same single row fetched above (the route only
  // calls this for approved ambassadors; fall back to zeros otherwise).
  const rates = ambassador ? await getEffectiveAmbassadorRates(ambassador, nativeDB) : { commissionPct: 0, flatBonusKobo: 0 }

  const commissionRollup = await d1Query(
    `SELECT total_commission_kobo FROM ambassador_commission_rollup WHERE user_id = ?`,
    [userId],
    nativeDB,
  )
  const archivedCommission = Number(commissionRollup.results?.[0]?.total_commission_kobo) || 0

  return {
    commissionPct: rates.commissionPct,
    flatBonusKobo: rates.flatBonusKobo,
    referralsThisMonth,
    reachedTier: reached ? { label: reached.label, minReferrals: reached.min_referrals_per_month, bonusKobo: reached.bonus_kobo } : null,
    nextTier: next ? { label: next.label, minReferrals: next.min_referrals_per_month, bonusKobo: next.bonus_kobo } : null,
    commissionEarnedTotalKobo: (commissionTotal.results?.[0]?.total ?? 0) + archivedCommission,
    commissionEarnedThisMonthKobo: commissionMonth.results?.[0]?.total ?? 0,
    tierBonusesTotalKobo: tierTotal.results?.[0]?.total ?? 0,
    tierBonusesThisMonthKobo: tierMonth.results?.[0]?.total ?? 0,
    withdrawableKobo: withdrawable,
    payouts: (payouts.results ?? []) as AmbassadorPayoutRow[],
  }
}
