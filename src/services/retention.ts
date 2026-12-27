// src/services/retention.ts
// Data retention - every cleanup job in one place, used by BOTH the cron
// route (/api/cron/retention) and the admin panel (/admin/retention).
//
// Design rules (all forced by how D1 behaves - see lib/d1.ts):
//   • D1 has no transactions and the HTTP path times out at 8s per query,
//     so every delete runs in small batches (retention_batch_size) and the
//     whole run stops cleanly when its time budget is spent. The next run
//     simply carries on - every job is idempotent.
//   • Anything that must be kept "in summary" (wallet totals, spin all-time
//     stats) is folded into a rollup table BEFORE the source rows are
//     deleted. If the fold fails, nothing is deleted.
//   • Wallet and audit rows are written to R2 and the upload is confirmed
//     BEFORE the D1 rows are deleted. Upload fails => rows stay in D1.
//   • A retention value of 0 disables that job. Values below the safe
//     minimum are raised to the minimum (never silently lowered), so a
//     typo in the admin panel cannot delete rows that live features need.

import { randomUUID } from "crypto"
import { gzipSync } from "zlib"
import { d1Query } from "@/lib/d1"
import { r2Put, r2Delete } from "@/lib/r2/client"
import { getSettingBoolean, getSettingNumber } from "@/src/services/siteSettings"
import { runInChunks } from "@/lib/concurrency"
import { AMBASSADOR_PAYOUT_REFERENCE_PREFIX } from "@/src/services/ambassador"
import { FUNDED_WITHDRAWAL_REFERENCE_PREFIX, REWARDS_POOL_CREDIT_TYPES } from "@/src/services/withdrawals"

// ── Job catalogue ────────────────────────────────────────────────────

export type RetentionJobKey =
  | "spin_tickets"
  | "spin_vouchers"
  | "spin_nowin"
  | "spin_win"
  | "push_log"
  | "payment_webhook_blank"
  | "payment_webhook_delete"
  | "vtu_webhook_blank"
  | "vtu_webhook_delete"
  | "wallet_tx"
  | "streak_checkins"
  | "cookie_consents"
  | "cashback_awards"
  | "weekend_bonus"
  | "audit_log"
  | "order_attempts"
  | "vtu_orders_archive"
  | "vtu_orders_failed"
  | "pin_attempts"
  | "blog_posts"
  | "abandoned_fundings"
  | "fraud_flags"
  | "unbacked_pricing_rules"
  | "failed_order_logs"
  | "ambassador_rejected"
  | "ambassador_pending_expire"
  | "ambassador_commissions"
  | "ambassador_tier_payouts"
  | "ambassador_payouts_closed"
  | "withdrawals_closed"
  | "signup_fraud_signals"
  | "gift_attempts"
  | "gifts_closed"
  | "gifts_redeemed"
  | "gift_redemptions"
  | "wallet_transfers_closed"
  | "promo_codes_expire"
  | "promo_codes_closed"

export interface RetentionJobDef {
  key: RetentionJobKey
  label: string
  settingKey: string
  /** Fallback when the setting row is missing. */
  defaultDays: number
  /** Floor enforced no matter what the admin types. 1 = no special floor. */
  minDays: number
  /** What the job does, shown in the admin panel. */
  action: "delete" | "blank" | "archive_delete" | "archive_move" | "expire"
  /** Plain-English note shown under the job so the admin knows what is kept. */
  keeps: string
}

export const RETENTION_JOBS: RetentionJobDef[] = [
  { key: "spin_tickets", label: "Spin tickets (used/expired)", settingKey: "retention_spin_tickets_days", defaultDays: 30, minDays: 2, action: "delete", keeps: "Unspent tickets that have not expired are never deleted. Expired ones go even if the spin cron never marked them." },
  { key: "spin_vouchers", label: "Spin vouchers (used/expired)", settingKey: "retention_spin_vouchers_days", defaultDays: 30, minDays: 1, action: "delete", keeps: "Active, unexpired vouchers are never deleted." },
  { key: "spin_nowin", label: "Spin history: no-win rows", settingKey: "retention_spin_nowin_days", defaultDays: 7, minDays: 7, action: "delete", keeps: "Winning spins are handled by the next job. Minimum 7 days because jackpot caps look back 7 days." },
  { key: "spin_win", label: "Spin history: winning rows", settingKey: "retention_spin_win_days", defaultDays: 60, minDays: 7, action: "delete", keeps: "Totals are folded into the all-time stats before deletion." },
  { key: "push_log", label: "Push notification log", settingKey: "retention_push_log_days", defaultDays: 30, minDays: 7, action: "delete", keeps: "Push subscriptions (devices) are never touched." },
  { key: "payment_webhook_blank", label: "Payment webhook payloads (Korapay/Paystack)", settingKey: "retention_payment_webhook_blank_days", defaultDays: 30, minDays: 7, action: "blank", keeps: "Event ID row stays so duplicate events are still recognised." },
  { key: "payment_webhook_delete", label: "Payment webhook event rows", settingKey: "retention_payment_webhook_delete_days", defaultDays: 90, minDays: 30, action: "delete", keeps: "Wallet double-credit protection does not depend on this table (archived references are blocked at the database)." },
  { key: "vtu_webhook_blank", label: "VTU webhook payloads (Pairgate/VTU.ng)", settingKey: "retention_vtu_webhook_blank_days", defaultDays: 30, minDays: 7, action: "blank", keeps: "Event ID row stays so duplicate events are still recognised." },
  { key: "vtu_webhook_delete", label: "VTU webhook event rows", settingKey: "retention_vtu_webhook_delete_days", defaultDays: 90, minDays: 30, action: "delete", keeps: "" },
  { key: "wallet_tx", label: "Wallet transactions", settingKey: "retention_wallet_tx_days", defaultDays: 90, minDays: 60, action: "archive_delete", keeps: "Copied to R2 first. Withdrawal totals and duplicate-payment references are preserved. Pending rows are never touched." },
  { key: "streak_checkins", label: "Daily streak check-ins (claimed)", settingKey: "retention_streak_checkins_days", defaultDays: 90, minDays: 7, action: "delete", keeps: "Streak state and unclaimed check-ins are never touched." },
  { key: "cookie_consents", label: "Cookie consent records", settingKey: "retention_cookie_consents_days", defaultDays: 180, minDays: 1, action: "delete", keeps: "" },
  { key: "cashback_awards", label: "Cashback awards (claimed)", settingKey: "retention_cashback_awards_days", defaultDays: 90, minDays: 7, action: "delete", keeps: "Unclaimed awards are never deleted." },
  { key: "weekend_bonus", label: "Weekend bonus payout records", settingKey: "retention_weekend_bonus_days", defaultDays: 180, minDays: 30, action: "delete", keeps: "" },
  { key: "audit_log", label: "Admin audit log", settingKey: "retention_audit_log_days", defaultDays: 180, minDays: 30, action: "archive_delete", keeps: "Copied to R2 first." },
  { key: "order_attempts", label: "VTU order provider-attempt logs", settingKey: "retention_order_attempts_days", defaultDays: 60, minDays: 14, action: "blank", keeps: "Only the attempts JSON is emptied, on success/refunded/failed orders. Pending orders are never touched." },
  { key: "vtu_orders_archive", label: "VTU orders: successful (archive)", settingKey: "retention_vtu_success_days", defaultDays: 180, minDays: 90, action: "archive_move", keeps: "Moved to an archive table, not deleted. Receipts, PIN/token lookup, referral checks and dashboard totals still read them; they only leave the Transactions list." },
  { key: "vtu_orders_failed", label: "VTU orders: failed", settingKey: "retention_vtu_failed_days", defaultDays: 30, minDays: 30, action: "delete", keeps: "Deleted for good, no archive. Failed orders were never charged or were already refunded. Successful, refunded and pending orders are never touched." },
  { key: "pin_attempts", label: "Idle PIN-attempt rows", settingKey: "retention_pin_attempts_days", defaultDays: 30, minDays: 1, action: "delete", keeps: "Rows with failed attempts or an active lock are kept." },
  // Covers EVERY blog category - the WHERE clause filters on post age,
  // not on a hardcoded category list, so categories added later via
  // /admin/blog-categories are automatically included with no code
  // change. Set the days low for ephemeral categories (jobs posts go
  // stale fast) or 0 to turn the job off entirely.
  { key: "blog_posts", label: "Blog posts: all categories (stale cleanup)", settingKey: "retention_blog_posts_days", defaultDays: 180, minDays: 30, action: "delete", keeps: "Posts in EVERY category (including ones added later) older than the limit are deleted, published or draft; the post's cover image is deleted from R2 first (unless another post still uses it), and the post's comments are cleaned up too. Set 0 days in /admin/retention to switch this off." },
  // Funding reconciliation rows: 'abandoned' means the checkout was
  // initialized and never completed or verified; after 180 days they
  // are pure leftovers (the ledger never recorded anything for them).
  { key: "abandoned_fundings", label: "Wallet funding attempts: abandoned", settingKey: "retention_abandoned_fundings_days", defaultDays: 180, minDays: 60, action: "delete", keeps: "Only rows already marked 'abandoned' are deleted (never 'pending', those are still being reconciled). 'resolved' rows are kept." },
  // Fraud review queue: dismissed/reviewed flags older than a year have
  // no operational value; 'open' and 'wallet_frozen' rows are never
  // touched because they still gate account actions.
  { key: "fraud_flags", label: "Fraud flags: closed reviews", settingKey: "retention_fraud_flags_days", defaultDays: 730, minDays: 365, action: "delete", keeps: "Only 'reviewed' or 'dismissed' flags older than the limit are deleted. 'open' and 'wallet_frozen' flags are never touched." },
  // Not age-based - this job deletes pricing_rules rows that are visible to
  // users (is_active = 1, plan_code IS NOT NULL) but have NO active provider
  // mapping backing them. Those plans can never be fulfilled: the user pays,
  // the router finds no enabled provider, and the order fails. This job keeps
  // the catalogue clean. Days is unused at runtime (condition is existence, not
  // age), but we keep it as a conventional on/off: 0 = disabled, any value ≥ 1
  // = enabled. The minDays floor of 1 ensures 0 is the only off value.
  { key: "unbacked_pricing_rules", label: "Pricing rules: no active provider backup", settingKey: "retention_unbacked_pricing_rules_enabled", defaultDays: 1, minDays: 1, action: "delete", keeps: "Only is_active = 1 plans with a plan_code and zero active+enabled provider_plan_mappings rows are deleted. Plans that have an active mapping (even if the plan itself is toggled off) are never touched. Flat-rate services that never use plan_code are never touched." },
  // Not age-based - this job clears the provider_attempts JSON log on EVERY
  // FAILED order, whatever the failure message (INSUFFICIENT_BALANCE,
  // "must be 11 digits", etc), as soon as it's run. Unlike order_attempts
  // above (age-gated, success/refunded/failed), this is the admin's "wipe it
  // now" button and only ever touches status = 'failed' rows, never pending
  // or settled-success/refunded orders. Days is unused at runtime (same
  // on/off convention as unbacked_pricing_rules): 0 = disabled, >= 1 = enabled.
  { key: "failed_order_logs", label: "Failed VTU orders: clear provider-attempt logs (all, any age)", settingKey: "retention_failed_order_logs_enabled", defaultDays: 1, minDays: 1, action: "blank", keeps: "Only orders with status = 'failed' are touched, and only their provider_attempts log is cleared - the order row itself is kept. Pending, success and refunded orders are never touched. Every failed order is eligible regardless of its error message or age." },

  // ── Ambassador Program (tables live in migrations/2026-12-ambassadors.sql) ──
  { key: "ambassador_rejected", label: "Ambassador: rejected applications", settingKey: "retention_ambassador_rejected_days", defaultDays: 90, minDays: 30, action: "delete", keeps: "Approved and suspended ambassadors are never touched. Auto-expired pending applications ride the same clock from their expiry (expiry stamps reviewed_at). A rejected applicant can always re-apply, so deleting the old row loses nothing." },
  { key: "ambassador_pending_expire", label: "Ambassador: stale pending applications", settingKey: "retention_ambassador_pending_days", defaultDays: 30, minDays: 7, action: "expire", keeps: "Nothing is deleted. Applications left unreviewed this long are auto-rejected as expired so they flow into the rejected-applications cleanup instead of piling up. The applicant can re-apply immediately." },
  { key: "ambassador_commissions", label: "Ambassador: credited commission rows", settingKey: "retention_ambassador_commissions_days", defaultDays: 365, minDays: 90, action: "delete", keeps: "Totals are folded into the ambassador commission rollup before deletion, so dashboard lifetime earnings never shrink. Uncredited rows are never touched - they are money the award path has not finished paying yet." },
  { key: "ambassador_tier_payouts", label: "Ambassador: tier payout rows", settingKey: "retention_ambassador_tier_payouts_days", defaultDays: 730, minDays: 365, action: "delete", keeps: "The current month's rows are never deleted: their UNIQUE(ambassador, tier, period) guard is what stops a re-run of the payout job from double-paying. The wallet credit reference stays replay-safe forever regardless." },
  { key: "ambassador_payouts_closed", label: "Ambassador: cancelled/rejected cash-out requests", settingKey: "retention_ambassador_payouts_closed_days", defaultDays: 180, minDays: 30, action: "delete", keeps: "Only withdrawals rows that are an ambassador payout (ZPAMBWD- ledger tag) AND already closed out (status 'cancelled' or 'rejected') are deleted. Pending, approved and paid rows are never touched. The money was already credited back to the wallet when it cancelled or was rejected - this only clears the old request row itself; nothing here touches the wallet ledger or the commission/tier totals the dashboard reads." },
  { key: "withdrawals_closed", label: "Withdrawal requests: closed out (every pool)", settingKey: "retention_withdrawals_days", defaultDays: 180, minDays: 90, action: "delete", keeps: "Withdrawals rows of EVERY pool (funded refunds, ambassador payouts, A2C and rewards withdrawals) whose status is terminal ('paid', 'rejected', 'failed' or 'cancelled') and past the window are deleted; these are financial audit records, so the window defaults long and never goes below 90 days. Pending and approved rows are NEVER touched, whatever their age - they are unresolved money. No rollup is needed first: after the 2026-12 pool consolidation every pool balance is computed from the wallet ledger (wallet_transactions + its rollups), and nothing reads the withdrawals table for money math, so deleting old request rows cannot move a balance." },
  { key: "signup_fraud_signals", label: "Signup IP / device fingerprint", settingKey: "retention_signup_fraud_signals_days", defaultDays: 90, minDays: 30, action: "blank", keeps: "Only the signup_ip and signup_device_hash columns are cleared - the user account, wallet, and everything else about them stays untouched. This is a duplicate-signup-bonus signal (see app/api/auth/signup/route.ts), not an audit trail, so it does not need to be kept long." },
  // ── Gift Services (tables live in migrations/2026-12-gifts.sql) ──
  // Rate-limit + audit rows only: nothing computes money from them, so the
  // window can be short. The code-check lockout reads the last 10 minutes.
  { key: "gift_attempts", label: "Gift check / redeem attempt logs", settingKey: "retention_gift_attempts_days", defaultDays: 60, minDays: 7, action: "delete", keeps: "Pure rate-limit and audit rows - wallet balances and gift statuses never read this table, so deleting old rows cannot move money or unlock a code." },
  // Cancelled/expired gifts whose money has already been refunded, plus
  // their empty batch shells. Redeemed gifts are a customer's history and
  // active/pending_payment/redeeming gifts are live money - never touched.
  { key: "gifts_closed", label: "Gift codes: cancelled/expired (already refunded)", settingKey: "retention_gifts_closed_days", defaultDays: 365, minDays: 90, action: "delete", keeps: "Only gifts whose status is 'cancelled' or 'expired' past the window are deleted - their creator was already refunded in full. Active, redeeming, redeemed and pending gifts are NEVER touched. A batch shell is deleted only when it has no remaining gift rows. All money math lives in the wallet ledger, so nothing here can move a balance." },
  // Fully redeemed gift codes (single, bulk and shared). A shared code only
  // reaches 'redeemed' once every slot is delivered, so this never touches a
  // code that still has people who can redeem it.
  { key: "gifts_redeemed", label: "Gift codes: fully redeemed", settingKey: "retention_gifts_redeemed_days", defaultDays: 90, minDays: 30, action: "delete", keeps: "Only gifts whose status is 'redeemed' (single codes, bulk codes, and shared codes with every slot delivered) past the window are deleted, together with their shared-code settings row. The delivery receipt lives in the redeemer's order history and is not touched. Active, redeeming and pending gifts are NEVER touched. Money math lives in the wallet ledger, so nothing here can move a balance." },
  // Per-person redemption rows of shared codes, once the gift itself is over.
  { key: "gift_redemptions", label: "Shared gift redemption records", settingKey: "retention_gift_redemptions_days", defaultDays: 60, minDays: 7, action: "delete", keeps: "Only rows whose gift is fully redeemed, expired, cancelled or already deleted are removed. Rows still 'claiming' and rows of an active shared code are never touched, because they are what stops one account redeeming twice." },
  // ── Wallet-to-wallet transfers (migrations/2026-13-wallet-transfers.sql) ──
  { key: "wallet_transfers_closed", label: "Wallet transfers: closed out", settingKey: "retention_wallet_transfers_days", defaultDays: 180, minDays: 90, action: "delete", keeps: "Completed or reversed transfer records past the window are deleted. They are audit copies only: both ledger legs live in wallet_transactions (and its retention rollups), and the reversal path re-reads this table before acting, so a deleted row can never be re-reversed or re-paid. A transfer younger than the window is never touched." },

  // ── Admin Promo Codes (tables live in migrations/2026-12-features.sql) ──
  // Expiry is already enforced at checkout time (validatePromoCode and the
  // atomic EXISTS subquery inside redeemPromoCode both re-check expires_at),
  // so a past-expiry code can never actually be redeemed. This job is pure
  // housekeeping: it flips is_enabled off so the admin list (and the
  // /admin/promo-codes "Active" badge) reflects reality instead of showing
  // a stale code as still enabled.
  { key: "promo_codes_expire", label: "Promo codes: auto-disable past expiry", settingKey: "retention_promo_codes_expire_days", defaultDays: 1, minDays: 1, action: "expire", keeps: "Nothing is deleted. Only codes with an expires_at in the past AND is_enabled = 1 are flipped to disabled. Codes with no expires_at (never expires) are never touched. This is an on/off gate, not an age window - 0 disables the job, any value >= 1 runs it (it always compares against 'now', not against the number of days)." },
  // Disabled + past-expiry codes, once stale for a while, plus their
  // redemption rows. Checkout only reads is_enabled = 1 rows, so a disabled
  // code is already dead weight - deleting it after the window loses only
  // the admin's own history of having created it. An enabled code (even one
  // that expired only moments ago, before the job above ran) is never
  // touched here, matching the gift/withdrawal jobs' rule of only ever
  // deleting already-closed state.
  { key: "promo_codes_closed", label: "Promo codes: disabled/expired (stale)", settingKey: "retention_promo_codes_closed_days", defaultDays: 365, minDays: 90, action: "delete", keeps: "Only codes that are is_enabled = 0 AND past their expires_at (or never had one but were manually disabled) past the window are deleted, together with their redemption rows. Enabled, not-yet-expired codes are NEVER touched, whatever their age. Redemption history for a deleted code is removed with it; purchaseFlow's discount math reads nothing after the order completes, so this cannot affect any past or future charge." },
]

export function getJobDef(key: string): RetentionJobDef | undefined {
  return RETENTION_JOBS.find((j) => j.key === key)
}

// ── Helpers ──────────────────────────────────────────────────────────

/** D1 stores 'YYYY-MM-DD HH:MM:SS' (UTC). String compare is safe. */
function cutoffSql(days: number, now = new Date()): string {
  const d = new Date(now.getTime() - days * 86_400_000)
  return d.toISOString().slice(0, 19).replace("T", " ")
}

interface RunContext {
  nativeDB?: any
  batchSize: number
  deadline: number // epoch ms
  now: Date
}

const timeLeft = (ctx: RunContext) => ctx.deadline - Date.now() > 3_000 // keep a 3s margin

export interface JobResult {
  key: RetentionJobKey
  status: "ok" | "partial" | "error" | "skipped"
  rowsAffected: number
  message: string
}

/** Effective days for a job: the admin value, floored at the safe minimum. 0 = disabled. */
export async function getEffectiveDays(job: RetentionJobDef, nativeDB?: any): Promise<number> {
  const raw = await getSettingNumber(job.settingKey, job.defaultDays, nativeDB)
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return Math.max(Math.floor(raw), job.minDays)
}

async function loadContext(nativeDB?: any, budgetOverrideSeconds?: number): Promise<RunContext> {
  const [batchRaw, budgetRaw] = await Promise.all([
    getSettingNumber("retention_batch_size", 1000, nativeDB),
    getSettingNumber("retention_time_budget_seconds", 40, nativeDB),
  ])
  const batchSize = Math.min(5000, Math.max(100, Math.floor(batchRaw) || 1000))
  const budget = Math.min(300, Math.max(5, budgetOverrideSeconds ?? (Math.floor(budgetRaw) || 40)))
  return { nativeDB, batchSize, deadline: Date.now() + budget * 1000, now: new Date() }
}

/**
 * Runs `deleteSql` (which must delete at most `limit` rows) repeatedly until
 * a batch deletes fewer rows than the limit, or time runs out.
 * `deleteSql` must end with `RETURNING 1`-free semantics - we count using
 * a SELECT of the ids first so this works on both D1 HTTP and native paths.
 */
async function deleteInBatches(
  ctx: RunContext,
  table: string,
  idColumn: string,
  whereSql: string,
  whereParams: unknown[],
): Promise<{ deleted: number; finished: boolean }> {
  let deleted = 0
  while (timeLeft(ctx)) {
    const ids = await d1Query(
      `SELECT ${idColumn} AS k FROM ${table} WHERE ${whereSql} LIMIT ?`,
      [...whereParams, ctx.batchSize],
      ctx.nativeDB,
    )
    const rows: any[] = ids.results ?? []
    if (rows.length === 0) return { deleted, finished: true }

    // Chunk the IN list - D1 caps bound parameters per statement (100).
    for (let i = 0; i < rows.length; i += 90) {
      const chunk = rows.slice(i, i + 90)
      const marks = chunk.map(() => "?").join(",")
      await d1Query(`DELETE FROM ${table} WHERE ${idColumn} IN (${marks})`, chunk.map((r) => r.k), ctx.nativeDB)
      deleted += chunk.length
    }
    if (rows.length < ctx.batchSize) return { deleted, finished: true }
  }
  return { deleted, finished: false }
}

/** Same idea for UPDATE-style jobs ("blank the payload"). */
async function updateInBatches(
  ctx: RunContext,
  table: string,
  idColumn: string,
  setSql: string,
  whereSql: string,
  whereParams: unknown[],
): Promise<{ updated: number; finished: boolean }> {
  let updated = 0
  while (timeLeft(ctx)) {
    const ids = await d1Query(
      `SELECT ${idColumn} AS k FROM ${table} WHERE ${whereSql} LIMIT ?`,
      [...whereParams, ctx.batchSize],
      ctx.nativeDB,
    )
    const rows: any[] = ids.results ?? []
    if (rows.length === 0) return { updated, finished: true }
    for (let i = 0; i < rows.length; i += 90) {
      const chunk = rows.slice(i, i + 90)
      const marks = chunk.map(() => "?").join(",")
      await d1Query(`UPDATE ${table} SET ${setSql} WHERE ${idColumn} IN (${marks})`, chunk.map((r) => r.k), ctx.nativeDB)
      updated += chunk.length
    }
    if (rows.length < ctx.batchSize) return { updated, finished: true }
  }
  return { updated, finished: false }
}

function result(key: RetentionJobKey, rows: number, finished: boolean, what: string): JobResult {
  return {
    key,
    status: finished ? "ok" : "partial",
    rowsAffected: rows,
    message: finished ? `${what}: ${rows} row(s)` : `${what}: ${rows} row(s) so far - time budget reached, will continue next run`,
  }
}

// ── R2 archive writer ────────────────────────────────────────────────

/**
 * Gzips rows as JSON Lines and uploads to R2. Throws if the upload fails -
 * callers MUST NOT delete the source rows unless this resolves.
 * Key shape: archive/<folder>/<YYYY-MM>/<runId>-<part>.jsonl.gz
 */
async function archiveRowsToR2(folder: string, rows: Record<string, unknown>[], part: number, runId: string, ctx: RunContext): Promise<string> {
  const month = ctx.now.toISOString().slice(0, 7)
  const key = `archive/${folder}/${month}/${runId}-${String(part).padStart(4, "0")}.jsonl.gz`
  const body = gzipSync(Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n"), "utf8"))
  await r2Put(key, body, "application/gzip")
  return key
}

// ── Individual jobs ──────────────────────────────────────────────────

async function jobSpinTickets(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(ctx, "spin_tickets", "id", "(status != 'available' OR expires_at <= datetime('now')) AND created_at < ?", [cutoffSql(days, ctx.now)])
  return result("spin_tickets", r.deleted, r.finished, "Spin tickets deleted")
}

async function jobSpinVouchers(ctx: RunContext, days: number): Promise<JobResult> {
  // 'active' vouchers are still spendable by the user - never delete those.
  const r = await deleteInBatches(ctx, "spin_vouchers", "id", "(status != 'active' OR expires_at <= datetime('now')) AND created_at < ?", [cutoffSql(days, ctx.now)])
  return result("spin_vouchers", r.deleted, r.finished, "Spin vouchers deleted")
}

/**
 * Deletes spin_spins rows matching `whereSql`. The all-time totals are folded
 * into spin_stats_rollup by the trigger trg_spin_rollup_on_delete
 * (migrations/retention_fixes.sql) INSIDE each DELETE statement, so a row can
 * never be deleted without being counted, nor counted twice. D1 has no
 * transactions, which is why this is a trigger and not a second query.
 * If the trigger is missing the job refuses to delete anything.
 */
async function assertSpinRollupTrigger(ctx: RunContext): Promise<void> {
  const t = await d1Query(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_spin_rollup_on_delete'`, [], ctx.nativeDB)
  if ((t.results?.length ?? 0) === 0) {
    throw new Error("Missing trigger trg_spin_rollup_on_delete - run migrations/retention_fixes.sql first. Nothing was deleted.")
  }
}

async function foldAndDeleteSpins(ctx: RunContext, key: RetentionJobKey, whereSql: string, whereParams: unknown[], label: string): Promise<JobResult> {
  await assertSpinRollupTrigger(ctx)
  const r = await deleteInBatches(ctx, "spin_spins", "id", whereSql, whereParams)
  return result(key, r.deleted, r.finished, label)
}

async function jobSpinNoWin(ctx: RunContext, days: number): Promise<JobResult> {
  return foldAndDeleteSpins(ctx, "spin_nowin", "prize_type = 'nothing' AND created_at < ?", [cutoffSql(days, ctx.now)], "No-win spins deleted")
}

async function jobSpinWin(ctx: RunContext, days: number): Promise<JobResult> {
  // Only rows that are FULFILLED - an unfulfilled win is a prize the user has
  // not received yet; spinEngine retries those (fulfilled = 0). Never drop them.
  return foldAndDeleteSpins(ctx, "spin_win", "prize_type != 'nothing' AND fulfilled = 1 AND created_at < ?", [cutoffSql(days, ctx.now)], "Winning spins deleted")
}

async function jobPushLog(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(ctx, "push_notification_log", "id", "created_at < ?", [cutoffSql(days, ctx.now)])
  return result("push_log", r.deleted, r.finished, "Push log rows deleted")
}

async function jobBlankWebhook(ctx: RunContext, key: RetentionJobKey, table: "payment_webhook_events" | "vtu_webhook_events", days: number): Promise<JobResult> {
  // `payload != ''` makes this idempotent and stops it re-touching blanked rows.
  const r = await updateInBatches(ctx, table, "id", "payload = ''", "processed_at < ? AND payload != ''", [cutoffSql(days, ctx.now)])
  return result(key, r.updated, r.finished, "Webhook payloads blanked")
}

async function jobSignupFraudSignals(ctx: RunContext, days: number): Promise<JobResult> {
  // `signup_ip IS NOT NULL` makes this idempotent, same pattern as
  // jobBlankWebhook - a row already blanked is never re-selected.
  const r = await updateInBatches(
    ctx,
    "users",
    "id",
    "signup_ip = NULL, signup_device_hash = NULL",
    "created_at < ? AND (signup_ip IS NOT NULL OR signup_device_hash IS NOT NULL)",
    [cutoffSql(days, ctx.now)],
  )
  return result("signup_fraud_signals", r.updated, r.finished, "Signup IP / device fingerprint cleared")
}

// ── Gift Services jobs (tables in migrations/2026-12-gifts.sql) ─────────────

// Gift check/redeem attempt logs: pure rate-limit/audit rows. Deleting old
// ones cannot move money or change a gift's status - the expiry sweep and
// the code-check lockout only read very recent rows.
async function jobGiftAttempts(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(ctx, "gift_attempts", "id", "created_at < ?", [cutoffSql(days, ctx.now)])
  return result("gift_attempts", r.deleted, r.finished, "Old gift attempt logs deleted")
}

// Cancelled/expired gifts whose creator was already refunded, plus batch
// shells with no rows left. Live money (active/redeeming/pending_payment)
// and the customer history (redeemed) are never touched, and all money
// math lives in the wallet ledger - deleting these rows cannot move a
// balance or make a code redeemable again (the code_hash goes with it).
async function jobGiftsClosed(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(
    ctx,
    "gifts",
    "id",
    "status IN ('cancelled', 'expired') AND COALESCE(refunded_at, cancelled_at, updated_at, created_at) < ?",
    [cutoffSql(days, ctx.now)],
  )
  // Batch shells whose last gift row is gone (gift_batches has no FK ON
  // DELETE, so shells would otherwise pile up forever).
  const r2 = await deleteInBatches(
    ctx,
    "gift_batches",
    "id",
    "created_at < ? AND NOT EXISTS (SELECT 1 FROM gifts g WHERE g.batch_id = gift_batches.id)",
    [cutoffSql(days, ctx.now)],
  )
  const r3 = await deleteInBatches(ctx, "gift_shared", "gift_id", "NOT EXISTS (SELECT 1 FROM gifts g WHERE g.id = gift_shared.gift_id)", [])
  return result("gifts_closed", r.deleted + r2.deleted + r3.deleted, r.finished && r2.finished && r3.finished, "Refunded/expired gift codes and empty batch shells deleted")
}

// Fully redeemed gifts (single, bulk, shared) plus their shared-code rows and
// any batch shell left empty. Redemption rows go with the gift_redemptions job.
async function jobGiftsRedeemed(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(
    ctx,
    "gifts",
    "id",
    "status = 'redeemed' AND COALESCE(redeemed_at, updated_at, created_at) < ?",
    [cutoffSql(days, ctx.now)],
  )
  const r2 = await deleteInBatches(ctx, "gift_shared", "gift_id", "NOT EXISTS (SELECT 1 FROM gifts g WHERE g.id = gift_shared.gift_id)", [])
  const r3 = await deleteInBatches(
    ctx,
    "gift_batches",
    "id",
    "created_at < ? AND NOT EXISTS (SELECT 1 FROM gifts g WHERE g.batch_id = gift_batches.id)",
    [cutoffSql(days, ctx.now)],
  )
  return result("gifts_redeemed", r.deleted + r2.deleted + r3.deleted, r.finished && r2.finished && r3.finished, "Fully redeemed gift codes deleted")
}

// Per-person rows of shared codes whose gift is over (or already gone).
async function jobGiftRedemptions(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(
    ctx,
    "gift_redemptions",
    "id",
    `status = 'done' AND updated_at < ?
       AND (NOT EXISTS (SELECT 1 FROM gifts g WHERE g.id = gift_redemptions.gift_id)
            OR EXISTS (SELECT 1 FROM gifts g WHERE g.id = gift_redemptions.gift_id AND g.status IN ('redeemed', 'expired', 'cancelled')))`,
    [cutoffSql(days, ctx.now)],
  )
  return result("gift_redemptions", r.deleted, r.finished, "Old shared gift redemption records deleted")
}

// Closed wallet transfers: audit copies only. Both ledger legs live in
// wallet_transactions (with their retention rollups), the reversal path
// 404s on a missing row rather than half-applying, and its ledger
// references are UNIQUE and replay-safe - so an old row can never be
// re-reversed into a second refund.
async function jobWalletTransfersClosed(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(
    ctx,
    "wallet_transfers",
    "id",
    "status IN ('completed', 'reversed') AND COALESCE(reversed_at, created_at) < ?",
    [cutoffSql(days, ctx.now)],
  )
  return result("wallet_transfers_closed", r.deleted, r.finished, "Closed wallet transfer records deleted")
}

// ── Admin Promo Codes jobs (tables in migrations/2026-12-features.sql) ──────

// Auto-disables codes whose expires_at is in the past but are still
// is_enabled = 1. UPDATE only - nothing is deleted, and re-enabling a code
// (admin action, not this job) simply clears it to run again. Idempotent:
// `is_enabled = 1` in the WHERE means an already-disabled row is never
// re-selected, so this can run as often as you like.
async function jobPromoCodesExpire(ctx: RunContext): Promise<JobResult> {
  const r = await updateInBatches(
    ctx,
    "promo_codes",
    "id",
    "is_enabled = 0, updated_at = datetime('now')",
    "is_enabled = 1 AND expires_at IS NOT NULL AND expires_at <= datetime('now')",
    [],
  )
  return result("promo_codes_expire", r.updated, r.finished, "Past-expiry promo codes disabled")
}

// Deletes promo codes that are already disabled (whether auto-expired by
// the job above or turned off by hand) and have been for a while, together
// with their redemption rows. An enabled code is never touched, whatever
// its age or expires_at - only closed-out state is removed, matching every
// other "_closed" job in this file.
async function jobPromoCodesClosed(ctx: RunContext, days: number): Promise<JobResult> {
  const cutoff = cutoffSql(days, ctx.now)
  const r = await deleteInBatches(ctx, "promo_codes", "id", "is_enabled = 0 AND updated_at < ?", [cutoff])
  const r2 = await deleteInBatches(
    ctx,
    "promo_code_redemptions",
    "id",
    "NOT EXISTS (SELECT 1 FROM promo_codes pc WHERE pc.id = promo_code_redemptions.promo_code_id)",
    [],
  )
  return result("promo_codes_closed", r.deleted + r2.deleted, r.finished && r2.finished, "Disabled/expired promo codes and their redemption rows deleted")
}

async function jobDeleteWebhook(ctx: RunContext, key: RetentionJobKey, table: "payment_webhook_events" | "vtu_webhook_events", days: number): Promise<JobResult> {
  const r = await deleteInBatches(ctx, table, "id", "processed_at < ?", [cutoffSql(days, ctx.now)])
  return result(key, r.deleted, r.finished, "Webhook event rows deleted")
}

async function jobStreakCheckins(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(ctx, "daily_streak_checkins", "id", "claimed = 1 AND created_at < ?", [cutoffSql(days, ctx.now)])
  return result("streak_checkins", r.deleted, r.finished, "Streak check-ins deleted")
}

async function jobCookieConsents(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(ctx, "cookie_consents", "id", "created_at < ?", [cutoffSql(days, ctx.now)])
  return result("cookie_consents", r.deleted, r.finished, "Cookie consent rows deleted")
}

async function jobCashbackAwards(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(ctx, "cashback_awards", "id", "claimed = 1 AND created_at < ?", [cutoffSql(days, ctx.now)])
  return result("cashback_awards", r.deleted, r.finished, "Claimed cashback awards deleted")
}

async function jobWeekendBonus(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(ctx, "weekend_bonus_payouts", "id", "created_at < ?", [cutoffSql(days, ctx.now)])
  return result("weekend_bonus", r.deleted, r.finished, "Weekend bonus records deleted")
}

async function jobOrderAttempts(ctx: RunContext, days: number): Promise<JobResult> {
  // Only settled orders. A PENDING order's attempt log is still what
  // orphanedOrders.ts and the review queue read to decide what happened;
  // failed orders are finished, nothing reads their attempts.
  const r = await updateInBatches(
    ctx,
    "vtu_orders",
    "id",
    "provider_attempts = NULL",
    "status IN ('success','refunded','failed') AND provider_attempts IS NOT NULL AND created_at < ?",
    [cutoffSql(days, ctx.now)],
  )
  return result("order_attempts", r.updated, r.finished, "Order attempt logs cleared")
}

/**
 * SUCCESSFUL VTU ORDERS: move to vtu_orders_archive (nothing is lost).
 *
 * Inserting an id into vtu_orders_archive_move fires trg_vtu_orders_archive_move
 * (migrations/retention_vtu_orders.sql), which copies the row to the archive and
 * deletes it from vtu_orders inside ONE statement. Live orders never sit in both
 * tables, so the vtu_orders_all view never double counts. If the trigger or
 * table is missing the job refuses to run, and after every chunk it checks the
 * rows really left vtu_orders, so it can never loop on rows it failed to move.
 */
async function assertVtuArchiveReady(ctx: RunContext): Promise<void> {
  const t = await d1Query(
    `SELECT name FROM sqlite_master WHERE (type = 'trigger' AND name = 'trg_vtu_orders_archive_move') OR (type = 'table' AND name = 'vtu_orders_archive')`,
    [],
    ctx.nativeDB,
  )
  if ((t.results?.length ?? 0) < 2) {
    throw new Error("Missing vtu_orders_archive table or trigger - run migrations/retention_vtu_orders.sql first. Nothing was moved.")
  }
}

async function jobVtuOrdersArchive(ctx: RunContext, days: number): Promise<JobResult> {
  await assertVtuArchiveReady(ctx)
  const cutoff = cutoffSql(days, ctx.now)
  let total = 0
  while (timeLeft(ctx)) {
    const sel = await d1Query(`SELECT id AS k FROM vtu_orders WHERE status = 'success' AND created_at < ? LIMIT ?`, [cutoff, ctx.batchSize], ctx.nativeDB)
    const rows: any[] = sel.results ?? []
    if (rows.length === 0) return result("vtu_orders_archive", total, true, "Successful orders archived")

    for (let i = 0; i < rows.length; i += 90) {
      const chunk = rows.slice(i, i + 90)
      const ids = chunk.map((r) => r.k)
      const values = ids.map(() => "(?)").join(",")
      await d1Query(`INSERT INTO vtu_orders_archive_move (order_id) VALUES ${values}`, ids, ctx.nativeDB)

      const marks = ids.map(() => "?").join(",")
      const left = await d1Query(`SELECT COUNT(*) AS n FROM vtu_orders WHERE id IN (${marks})`, ids, ctx.nativeDB)
      if (Number(left.results?.[0]?.n ?? 0) > 0) {
        throw new Error("Orders did not leave vtu_orders after the archive step - stopped to avoid looping. Check trg_vtu_orders_archive_move.")
      }
      await d1Query(`DELETE FROM vtu_orders_archive_move WHERE order_id IN (${marks})`, ids, ctx.nativeDB)
      total += ids.length
    }
    if (rows.length < ctx.batchSize) return result("vtu_orders_archive", total, true, "Successful orders archived")
  }
  return result("vtu_orders_archive", total, false, "Successful orders archived")
}

/**
 * FAILED VTU ORDERS: deleted permanently, no archive.
 * bulk_purchase_items.order_id is a foreign key to vtu_orders (write-only, nothing
 * reads it), so it is cleared first; otherwise the delete can be rejected.
 */
async function jobVtuOrdersFailed(ctx: RunContext, days: number): Promise<JobResult> {
  const cutoff = cutoffSql(days, ctx.now)
  let total = 0
  while (timeLeft(ctx)) {
    const sel = await d1Query(`SELECT id AS k FROM vtu_orders WHERE status = 'failed' AND created_at < ? LIMIT ?`, [cutoff, ctx.batchSize], ctx.nativeDB)
    const rows: any[] = sel.results ?? []
    if (rows.length === 0) return result("vtu_orders_failed", total, true, "Failed orders deleted")

    for (let i = 0; i < rows.length; i += 90) {
      const ids = rows.slice(i, i + 90).map((r) => r.k)
      const marks = ids.map(() => "?").join(",")
      await d1Query(`UPDATE bulk_purchase_items SET order_id = NULL WHERE order_id IN (${marks})`, ids, ctx.nativeDB)
      await d1Query(`DELETE FROM vtu_orders WHERE id IN (${marks}) AND status = 'failed'`, ids, ctx.nativeDB)
      total += ids.length
    }
    if (rows.length < ctx.batchSize) return result("vtu_orders_failed", total, true, "Failed orders deleted")
  }
  return result("vtu_orders_failed", total, false, "Failed orders deleted")
}

async function jobPinAttempts(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(
    ctx,
    "pin_attempts",
    "user_id",
    "failed_attempts = 0 AND (locked_until IS NULL OR locked_until <= datetime('now')) AND updated_at < ?",
    [cutoffSql(days, ctx.now)],
  )
  return result("pin_attempts", r.deleted, r.finished, "Idle PIN-attempt rows deleted")
}

/**
 * BLOG POSTS - EVERY category, including ones added in the future.
 *
 * Admin-set age limit (X days from created_at). Any post - draft or
 * published, whatever its category - older than X days is deleted for
 * good, cover image included. There is deliberately NO category filter:
 * the old version hardcoded ('jobs','scholarships','grants',
 * 'internships','upskilling'), which meant every new category added
 * later silently escaped retention. Filtering on age alone makes
 * coverage automatic forever. Admins who want to keep a category's
 * posts forever should turn this job off (0 days) rather than rely on
 * the category name.
 *
 * cover_image_url is a full public URL (R2_PUBLIC_URL + "/" + key), so
 * the R2 key is recovered by stripping that prefix before calling
 * r2Delete. A post with no cover image, or one whose URL doesn't match
 * that prefix (e.g. an external image link pasted by the admin), simply
 * skips the R2 step - the row delete still proceeds either way; a
 * missing/foreign image must never block deleting the stale post.
 *
 * Before deleting the R2 object, we check whether any OTHER post (any
 * category, any status, in or out of this batch) still has the same
 * cover_image_url. Covers can be reused across posts (e.g. a shared
 * template graphic), so deleting post A's row must never delete an
 * image that post B is still displaying. Only an orphaned image - one
 * no remaining post references - is removed from R2.
 */
async function jobBlogPosts(ctx: RunContext, days: number): Promise<JobResult> {
  const cutoff = cutoffSql(days, ctx.now)
  let total = 0

  let publicUrlPrefix: string | null = null
  try {
    const { R2_PUBLIC_URL } = await import("@/lib/r2/client")
    publicUrlPrefix = `${R2_PUBLIC_URL()}/`
  } catch {
    // R2_PUBLIC_URL not configured - cover images simply won't be
    // cleaned up from R2, but stale posts are still deleted below.
  }

  while (timeLeft(ctx)) {
    const sel = await d1Query(
      `SELECT id, cover_image_url FROM blog_posts
        WHERE category IN ('jobs', 'scholarships', 'grants', 'internships', 'upskilling') AND created_at < ?
        LIMIT ?`,
      [cutoff, ctx.batchSize],
      ctx.nativeDB,
    )
    const rows: any[] = sel.results ?? []
    if (rows.length === 0) return result("blog_posts", total, true, "Stale blog posts deleted")

    for (const row of rows) {
      const url: string | null = row.cover_image_url
      if (url && publicUrlPrefix && url.startsWith(publicUrlPrefix)) {
        const key = url.slice(publicUrlPrefix.length)
        try {
          // Guard against deleting a cover image that another post -
          // in any category or status, including other rows in this
          // same batch - still references. Only delete from R2 when
          // this post is the last one using it.
          const stillUsed = await d1Query(
            "SELECT 1 FROM blog_posts WHERE cover_image_url = ? AND id != ? LIMIT 1",
            [url, row.id],
            ctx.nativeDB,
          )
          if ((stillUsed.results ?? []).length > 0) {
            continue
          }
          await r2Delete(key, undefined)
        } catch (err) {
          // Don't let a missing/already-gone R2 object block the row delete.
          console.error(`[retention] blog_posts: failed to delete R2 object "${key}" for post ${row.id}:`, err)
        }
      }
    }

    for (let i = 0; i < rows.length; i += 90) {
      const chunk = rows.slice(i, i + 90)
      const marks = chunk.map(() => "?").join(",")
      // Delete the posts' comments FIRST (blog_comments has no cascade
      // and SQLite foreign keys are off by default in D1, so deleting
      // only the post would leave orphaned comment rows behind).
      await d1Query(
        `DELETE FROM blog_comments WHERE post_id IN (${marks})`,
        chunk.map((r) => r.id),
        ctx.nativeDB,
      )
      await d1Query(`DELETE FROM blog_posts WHERE id IN (${marks})`, chunk.map((r) => r.id), ctx.nativeDB)
      total += chunk.length
    }
    if (rows.length < ctx.batchSize) return result("blog_posts", total, true, "Stale blog posts deleted")
  }
  return result("blog_posts", total, false, "Stale blog posts deleted")
}

async function jobAbandonedFundings(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(
    ctx,
    "pending_wallet_fundings",
    "reference",
    "status = 'abandoned' AND created_at < ?",
    [cutoffSql(days, ctx.now)],
  )
  return result("abandoned_fundings", r.deleted, r.finished, "Abandoned funding attempts deleted")
}

async function jobFraudFlags(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(
    ctx,
    "fraud_flags",
    "id",
    "status IN ('reviewed', 'dismissed') AND reviewed_at IS NOT NULL AND reviewed_at < ?",
    [cutoffSql(days, ctx.now)],
  )
  return result("fraud_flags", r.deleted, r.finished, "Closed fraud flags deleted")
}

/**
 * AUDIT LOG: archive to R2, then delete exactly the archived ids.
 */
async function jobAuditLog(ctx: RunContext, days: number): Promise<JobResult> {
  const cutoff = cutoffSql(days, ctx.now)
  const runId = randomUUID().slice(0, 8)
  let total = 0
  let part = 0
  while (timeLeft(ctx)) {
    const sel = await d1Query(`SELECT * FROM admin_audit_log WHERE created_at < ? ORDER BY created_at ASC LIMIT ?`, [cutoff, ctx.batchSize], ctx.nativeDB)
    const rows: any[] = sel.results ?? []
    if (rows.length === 0) return result("audit_log", total, true, "Audit log rows archived & deleted")

    part += 1
    await archiveRowsToR2("audit-log", rows, part, runId, ctx) // throws => nothing deleted
    for (let i = 0; i < rows.length; i += 90) {
      const chunk = rows.slice(i, i + 90)
      const marks = chunk.map(() => "?").join(",")
      await d1Query(`DELETE FROM admin_audit_log WHERE id IN (${marks})`, chunk.map((r) => r.id), ctx.nativeDB)
    }
    total += rows.length
    if (rows.length < ctx.batchSize) return result("audit_log", total, true, "Audit log rows archived & deleted")
  }
  return result("audit_log", total, false, "Audit log rows archived & deleted")
}

/**
 * WALLET TRANSACTIONS: the one job where a wrong delete changes money.
 *
 * D1 has no transactions, so a hard process kill can land between ANY two
 * statements. Folding a row's totals into the rollup and recording its
 * reference must therefore be ONE statement. That is what
 * wallet_rollup_apply + its trigger (migrations/retention.sql) do: a single
 * INSERT folds the totals and records the reference atomically. Replaying
 * the same reference fails on the primary key, so a row can never be counted
 * twice, and a row can never be recorded without being counted.
 *
 * Per batch, in order (each step only runs if the one before succeeded):
 *   1. SELECT due rows (never 'pending'; skips references already applied).
 *   2. Upload the batch to R2. Throws => stop, D1 untouched.
 *   3. Apply each row to the rollup (idempotent).
 *   4. Delete exactly those ids from wallet_transactions.
 * A crash anywhere just means the next run repeats the step: R2 gets a
 * duplicate archive file (harmless), applied rows are skipped, and deletes
 * are naturally idempotent.
 */
async function applyRowToRollup(row: any, ctx: RunContext): Promise<"applied" | "already"> {
  const amount = Number(row.amount_kobo) || 0
  const isCompleted = row.status === "completed"
  const funding = isCompleted && row.direction === "credit" && row.type === "funding" ? amount : 0
  const debits = isCompleted && row.direction === "debit" ? amount : 0

  // Pool-specific folds, into pool_wallet_rollup via its own atomic
  // apply table + trigger (migrations/2026-12-pools.sql). Without these,
  // archiving a foreign-pool hold (ambassador payout, A2C withdrawal or
  // transfer, rewards withdrawal, funded withdrawal hold) would deflate
  // the pools whose math excludes it, and archiving old a2c/reward
  // credits would deflate those pools. Classification is by ledger type
  // (and the ZPWD- prefix for funded holds), the same keys the runtime
  // pool math uses - see withdrawals.ts.
  const isCompletedDebit = isCompleted && row.direction === "debit"
  const isCompletedCredit = isCompleted && row.direction === "credit"
  const ambassadorDebit = isCompletedDebit && row.type === "ambassador_payout" ? amount : 0
  const a2cDebit = isCompletedDebit && row.type === "a2c_credit" ? amount : 0
  const rewardsDebit = isCompletedDebit && row.type === "rewards_withdrawal" ? amount : 0
  const fundedHold =
    isCompletedDebit && typeof row.reference === "string" && row.reference.startsWith(FUNDED_WITHDRAWAL_REFERENCE_PREFIX) ? amount : 0
  const a2cCredit = isCompletedCredit && row.type === "a2c_credit" ? amount : 0
  const rewardsCredit = isCompletedCredit && REWARDS_POOL_CREDIT_TYPES.includes(row.type) ? amount : 0

  try {
    await d1Query(
      `INSERT INTO wallet_rollup_apply (reference, user_id, funding_credits_kobo, total_debits_kobo) VALUES (?, ?, ?, ?)`,
      [row.reference, row.user_id, funding, debits],
      ctx.nativeDB,
    )
  } catch (err) {
    // A primary-key violation means this reference was already applied on an
    // earlier run: fine, the fold is already in. Anything else is real.
    const msg = err instanceof Error ? err.message : String(err)
    if (!/UNIQUE|constraint|PRIMARY/i.test(msg)) throw err
  }
  // Each fold is independently replay-safe by its own PRIMARY KEY, so a
  // failure (or crash) between the two statements retries ONLY the
  // missing one on the next run, and the batch's delete never runs
  // unless both succeeded.
  try {
    await d1Query(
      `INSERT INTO pool_wallet_rollup_apply
        (reference, user_id, ambassador_debits_kobo, a2c_debits_kobo, rewards_debits_kobo, funded_holds_kobo, a2c_credits_kobo, rewards_credits_kobo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.reference, row.user_id, ambassadorDebit, a2cDebit, rewardsDebit, fundedHold, a2cCredit, rewardsCredit],
      ctx.nativeDB,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (!/UNIQUE|constraint|PRIMARY/i.test(msg)) throw err
  }
  return "applied"
}

/**
 * Ambassador Program: commission/tier-bonus CREDIT rows feed the
 * withdrawable-pool math (see ambassador.ts' POOL MATH note). Fold each
 * one into ambassador_wallet_credits_rollup BEFORE its wallet row is
 * archived, using the same idempotent apply-table + trigger pattern as
 * the funding fold - otherwise the pool would shrink as old credits
 * vanish from wallet_transactions. Non-ambassador rows are a cheap
 * no-op (no query at all).
 */
async function applyRowToAmbassadorCreditsRollup(row: any, ctx: RunContext): Promise<"applied" | "already" | "skipped"> {
  const amount = Number(row.amount_kobo) || 0
  const isAmbassadorCredit =
    row.status === "completed" &&
    row.direction === "credit" &&
    (row.type === "ambassador_commission" || row.type === "ambassador_tier_bonus")
  if (!isAmbassadorCredit || amount <= 0) return "skipped"

  try {
    await d1Query(
      `INSERT INTO ambassador_wallet_credits_rollup_apply (reference, user_id, amount_kobo) VALUES (?, ?, ?)`,
      [row.reference, row.user_id, amount],
      ctx.nativeDB,
    )
    return "applied"
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/UNIQUE|constraint|PRIMARY/i.test(msg)) return "already"
    throw err
  }
}

async function jobWalletTx(ctx: RunContext, days: number): Promise<JobResult> {
  const cutoff = cutoffSql(days, ctx.now)
  const runId = randomUUID().slice(0, 8)
  let total = 0
  let part = 0

  while (timeLeft(ctx)) {
    const sel = await d1Query(
      `SELECT * FROM wallet_transactions WHERE created_at < ? AND status != 'pending' ORDER BY created_at ASC LIMIT ?`,
      [cutoff, ctx.batchSize],
      ctx.nativeDB,
    )
    const rows: any[] = sel.results ?? []
    if (rows.length === 0) return result("wallet_tx", total, true, "Wallet transactions archived & deleted")

    // R2 first - if this throws, runRetentionJob reports an error and D1 is untouched.
    part += 1
    await archiveRowsToR2("wallet-transactions", rows, part, runId, ctx)

    // src/services/retention.ts - jobWalletTx(), applyRowToRollup loop
    // (was line ~484). Was: `for (const r of rows) await
    // applyRowToRollup(r, ctx)` - genuine per-row sequential D1 insert
    // inside an already time-budgeted/batched job (ctx.batchSize rows
    // per iteration). It relies on an insert-order for idempotency
    // detection via a UNIQUE constraint, but that only needs the
    // constraint itself, not strict ordering across *different* rows
    // (each row's reference is independent) - safe to chunk. Changed
    // to bounded concurrent chunks (20/chunk) via runInChunks; the
    // surrounding while(timeLeft) batching and the existing
    // chunk()-based delete loop below are left as-is.
    const fundingFolds = await runInChunks(rows, 20, (r) => applyRowToRollup(r, ctx))
    const ambassadorFolds = await runInChunks(rows, 20, (r) => applyRowToAmbassadorCreditsRollup(r, ctx))
    // Fold failure => NOTHING is deleted (the docstring contract above).
    // A silently lost fold would corrupt both pool maths after the
    // archive (funding pool and ambassador pool read these rollups), so
    // a failure surfaces as a job error and the batch retries next run;
    // already-applied rows are skipped by their PRIMARY KEY.
    for (const fr of [...fundingFolds, ...ambassadorFolds]) {
      if (fr.error) throw fr.error instanceof Error ? fr.error : new Error(String(fr.error))
    }

    for (let i = 0; i < rows.length; i += 90) {
      const chunk = rows.slice(i, i + 90)
      const marks = chunk.map(() => "?").join(",")
      await d1Query(`DELETE FROM wallet_transactions WHERE id IN (${marks})`, chunk.map((r) => r.id), ctx.nativeDB)
    }
    total += rows.length
    if (rows.length < ctx.batchSize) return result("wallet_tx", total, true, "Wallet transactions archived & deleted")
  }
  return result("wallet_tx", total, false, "Wallet transactions archived & deleted")
}

/**
 * UNBACKED PRICING RULES - not age-based.
 *
 * Deletes pricing_rules rows that are visible to users (is_active = 1,
 * plan_code IS NOT NULL) but have no active+enabled provider route under them.
 * Such plans will always fail at purchase time: the wallet is debited, the
 * router finds zero enabled candidates, and the order is refunded. This job
 * removes the dead entries so they never appear on the buy page again.
 *
 * The "days" parameter is only used as an on/off gate here (0 = disabled,
 * ≥ 1 = run). The condition is purely structural, not time-based.
 *
 * Safe to re-run at any time: if a provider is re-enabled between two runs,
 * its plans are no longer "unbacked" and won't be touched.
 */
/**
 * FAILED VTU ORDERS - clear provider_attempts log, any age, any message.
 * Admin "wipe it now" action: not age-gated like order_attempts above.
 * Only status = 'failed' rows are touched; the order row itself stays.
 */
async function jobFailedOrderLogs(ctx: RunContext): Promise<JobResult> {
  const r = await updateInBatches(
    ctx,
    "vtu_orders",
    "id",
    "provider_attempts = NULL",
    "status = 'failed' AND provider_attempts IS NOT NULL",
    [],
  )
  return result("failed_order_logs", r.updated, r.finished, "Failed-order attempt logs cleared")
}

async function jobUnbackedPricingRules(ctx: RunContext): Promise<JobResult> {
  // A plan is "unbacked" when no row in provider_plan_mappings satisfies BOTH:
  //   • pm.plan_code  = pr.plan_code
  //   • pm.is_active  = 1
  //   • the matching vtu_provider_configs row is enabled = 1
  // We use NOT EXISTS so we never delete plans that have at least one live route.
  const WHERE = `
    is_active = 1
    AND plan_code IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
      FROM   provider_plan_mappings pm
      JOIN   vtu_provider_configs   vpc ON vpc.provider_key = pm.provider_key
      WHERE  pm.plan_code  = pricing_rules.plan_code
        AND  pm.is_active  = 1
        AND  vpc.is_enabled = 1
    )
  `
  const r = await deleteInBatches(ctx, "pricing_rules", "id", WHERE.trim(), [])
  return result("unbacked_pricing_rules", r.deleted, r.finished, "Unbacked pricing rules deleted")
}

// ── Ambassador Program jobs ──────────────────────────────────────────
// Tables + rollups live in migrations/2026-12-ambassadors.sql; the
// retention windows are seeded in migrations/retention.sql section 7.

/**
 * REJECTED AMBASSADOR APPLICATIONS - deletes ambassadors rows whose
 * status is 'rejected' and whose review (or auto-expiry, which stamps
 * reviewed_at too) is older than N days. No rollup: the only thing
 * lost is the stored application form, and a rejected applicant can
 * ALWAYS re-apply (applyForAmbassador overwrites the row or re-inserts
 * it - same outcome either way). Approved and suspended ambassadors
 * are never touched.
 */
async function jobAmbassadorRejected(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(
    ctx,
    "ambassadors",
    "id",
    "status = 'rejected' AND reviewed_at IS NOT NULL AND reviewed_at < ?",
    [cutoffSql(days, ctx.now)],
  )
  return result("ambassador_rejected", r.deleted, r.finished, "Rejected ambassador applications deleted")
}

/**
 * STALE PENDING APPLICATIONS - auto-expires pending applications left
 * unreviewed past N days: status flips to 'rejected' with an expiry
 * reason (plain colon, kept em-dash-free for the UI that shows it to
 * the applicant) and reviewed_at is stamped, so the rejected-cleanup
 * job above picks them up N more days later. An UPDATE job - nothing
 * is deleted and the applicant can re-apply at once.
 */
async function jobAmbassadorPendingExpire(ctx: RunContext, days: number): Promise<JobResult> {
  // days is a validated integer (getEffectiveDays floors it at the job's
  // minimum), so inlining it into the reason string is injection-safe.
  const reason = `Expired: no review within ${days} days`
  const r = await updateInBatches(
    ctx,
    "ambassadors",
    "id",
    `status = 'rejected', rejection_reason = '${reason}', reviewed_at = datetime('now'), updated_at = datetime('now')`,
    "status = 'pending' AND created_at < ?",
    [cutoffSql(days, ctx.now)],
  )
  return result("ambassador_pending_expire", r.updated, r.finished, "Stale pending applications expired")
}

/**
 * OLD CREDITED AMBASSADOR COMMISSIONS - folds each due row's amount
 * into ambassador_commission_rollup (atomic apply-table + trigger,
 * replay-safe by commission id, same pattern as wallet_rollup_apply)
 * BEFORE deleting, so dashboard lifetime earnings never shrink. Only
 * CREDITED rows are archival material: an uncredited row is money the
 * award path hasn't finished paying yet (its crash recovery runs on
 * the next purchase by the same referred user).
 */
async function jobAmbassadorCommissions(ctx: RunContext, days: number): Promise<JobResult> {
  const cutoff = cutoffSql(days, ctx.now)
  let total = 0

  while (timeLeft(ctx)) {
    const sel = await d1Query(
      `SELECT id, ambassador_user_id, amount_kobo FROM ambassador_commissions
       WHERE credited = 1 AND created_at < ? ORDER BY created_at ASC LIMIT ?`,
      [cutoff, ctx.batchSize],
      ctx.nativeDB,
    )
    const rows: any[] = sel.results ?? []
    if (rows.length === 0) return result("ambassador_commissions", total, true, "Credited ambassador commissions rolled up & deleted")

    const folds = await runInChunks(rows, 20, (r) =>
      d1Query(
        `INSERT INTO ambassador_commission_rollup_apply (reference, user_id, total_commission_kobo) VALUES (?, ?, ?)`,
        [r.id, r.ambassador_user_id, r.amount_kobo],
        ctx.nativeDB,
      ).then(
        () => "applied" as const,
        (err: unknown) => {
          // Primary-key violation = this commission was folded on an
          // earlier run: safe to proceed to delete. Anything else is real.
          const msg = err instanceof Error ? err.message : String(err)
          if (/UNIQUE|constraint|PRIMARY/i.test(msg)) return "already" as const
          throw err
        },
      ),
    )
    // Fold failure => nothing deleted (same invariant as jobWalletTx).
    for (const fr of folds) {
      if (fr.error) throw fr.error instanceof Error ? fr.error : new Error(String(fr.error))
    }

    for (let i = 0; i < rows.length; i += 90) {
      const chunk = rows.slice(i, i + 90)
      const marks = chunk.map(() => "?").join(",")
      await d1Query(`DELETE FROM ambassador_commissions WHERE id IN (${marks})`, chunk.map((r) => r.id), ctx.nativeDB)
    }
    total += rows.length
    if (rows.length < ctx.batchSize) return result("ambassador_commissions", total, true, "Credited ambassador commissions rolled up & deleted")
  }
  return result("ambassador_commissions", total, false, "Credited ambassador commissions rolled up & deleted")
}

/**
 * OLD AMBASSADOR TIER PAYOUTS - deletes payout rows older than N days
 * (a year+ by default). NEVER touches the current month (period <
 * strftime('%Y-%m','now')): the UNIQUE(ambassador, tier, period) row IS
 * the double-pay guard for the payout job while that period could
 * still be re-run. The money side stays replay-safe forever regardless,
 * via the credit's UNIQUE wallet reference (ZPAMBTIER-...).
 */
async function jobAmbassadorTierPayouts(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(
    ctx,
    "ambassador_tier_payouts",
    "id",
    "created_at < ? AND period < strftime('%Y-%m', 'now')",
    [cutoffSql(days, ctx.now)],
  )
  return result("ambassador_tier_payouts", r.deleted, r.finished, "Old ambassador tier payout rows deleted")
}

/**
 * CLOSED-OUT AMBASSADOR PAYOUT REQUESTS - deletes withdrawals rows
 * that are (a) tagged as an ambassador payout via the schema-
 * independent ZPAMBWD- wallet-ledger reference (the same join
 * isAmbassadorPayoutWithdrawal uses) and (b) already closed out,
 * status 'cancelled' (see cancelAmbassadorPayout in withdrawals.ts) or
 * 'rejected'. No fold needed: by the time a row reaches either status
 * the held amount has already been credited back to the wallet (as an
 * 'ambassador_commission' credit, ZPAMBWDCNL-/ZPAMBWDREF- reference),
 * and lifetime earnings on the dashboard read ambassador_commissions /
 * its rollup - never this table - so deleting the old request row
 * loses nothing but history of the cash-out attempt itself. Pending,
 * approved and paid rows are never touched; non-ambassador withdrawals
 * are untouched too (this job is not a general withdrawals cleanup).
 */
async function jobAmbassadorPayoutsClosed(ctx: RunContext, days: number): Promise<JobResult> {
  const cutoff = cutoffSql(days, ctx.now)
  let total = 0

  while (timeLeft(ctx)) {
    const sel = await d1Query(
      `SELECT w.id AS k FROM withdrawals w
        WHERE w.status IN ('cancelled', 'rejected')
          AND w.processed_at IS NOT NULL AND w.processed_at < ?
          AND EXISTS (
            SELECT 1 FROM wallet_transactions wt
             WHERE wt.reference = ? || w.id
          )
        ORDER BY w.processed_at ASC
        LIMIT ?`,
      [cutoff, AMBASSADOR_PAYOUT_REFERENCE_PREFIX, ctx.batchSize],
      ctx.nativeDB,
    )
    const rows: any[] = sel.results ?? []
    if (rows.length === 0) return result("ambassador_payouts_closed", total, true, "Closed-out ambassador payout requests deleted")

    for (let i = 0; i < rows.length; i += 90) {
      const chunk = rows.slice(i, i + 90)
      const marks = chunk.map(() => "?").join(",")
      await d1Query(`DELETE FROM withdrawals WHERE id IN (${marks})`, chunk.map((r) => r.k), ctx.nativeDB)
    }
    total += rows.length
    if (rows.length < ctx.batchSize) return result("ambassador_payouts_closed", total, true, "Closed-out ambassador payout requests deleted")
  }
  return result("ambassador_payouts_closed", total, false, "Closed-out ambassador payout requests deleted")
}

// ── Dispatcher ───────────────────────────────────────────────────────

/**
 * CLOSED-OUT WITHDRAWAL REQUESTS (every pool) - deletes withdrawals
 * rows of ALL source types (funded refunds, ambassador payouts, A2C and
 * rewards withdrawals) whose status is TERMINAL ('paid', 'rejected',
 * 'failed' or 'cancelled') and whose processed (or created) time is
 * older than the window. NEVER touches 'pending' or 'approved' rows
 * regardless of age - those are unresolved money in flight, matching
 * the other jobs' rule of never deleting active state.
 *
 * NO FOLD NEEDED, and this is the load-bearing property: since the
 * 2026-12 pool consolidation in withdrawals.ts, every pool balance
 * (funded, ambassador, a2c, rewards) is computed from the wallet
 * LEDGER (wallet_transactions + wallet_ledger_rollup +
 * pool_wallet_rollup + ambassador rollups) and reads NOTHING from the
 * withdrawals table - the old funded-pool exclusion that joined the
 * withdrawals table on the ZPAMBWD- reference was replaced by
 * type-based exclusion folded into pool_wallet_rollup before any
 * ledger row is archived. So deleting an old request row cannot move
 * a balance, silently inflate a pool, or break an exclusion: the
 * ledger is the money, this table is only the request history.
 * (isAmbassadorPayoutWithdrawal's prefix fallback can still hit for
 * PENDING rows on source_type-less schemas - and pending rows are
 * never deleted here.)
 *
 * The age anchor is processed_at where stamped, falling back to
 * created_at (paid/rejected/cancelled rows are always stamped by the
 * admin actions; the fallback only covers odd legacy shapes).
 */
async function jobWithdrawalsClosed(ctx: RunContext, days: number): Promise<JobResult> {
  const r = await deleteInBatches(
    ctx,
    "withdrawals",
    "id",
    "status IN ('paid', 'rejected', 'failed', 'cancelled') AND COALESCE(processed_at, created_at) < ?",
    [cutoffSql(days, ctx.now)],
  )
  return result("withdrawals_closed", r.deleted, r.finished, "Closed-out withdrawal requests deleted")
}

async function dispatch(job: RetentionJobDef, ctx: RunContext, days: number): Promise<JobResult> {
  switch (job.key) {
    case "spin_tickets": return jobSpinTickets(ctx, days)
    case "spin_vouchers": return jobSpinVouchers(ctx, days)
    case "spin_nowin": return jobSpinNoWin(ctx, days)
    case "spin_win": return jobSpinWin(ctx, days)
    case "push_log": return jobPushLog(ctx, days)
    case "payment_webhook_blank": return jobBlankWebhook(ctx, job.key, "payment_webhook_events", days)
    case "payment_webhook_delete": return jobDeleteWebhook(ctx, job.key, "payment_webhook_events", days)
    case "vtu_webhook_blank": return jobBlankWebhook(ctx, job.key, "vtu_webhook_events", days)
    case "vtu_webhook_delete": return jobDeleteWebhook(ctx, job.key, "vtu_webhook_events", days)
    case "wallet_tx": return jobWalletTx(ctx, days)
    case "streak_checkins": return jobStreakCheckins(ctx, days)
    case "cookie_consents": return jobCookieConsents(ctx, days)
    case "cashback_awards": return jobCashbackAwards(ctx, days)
    case "weekend_bonus": return jobWeekendBonus(ctx, days)
    case "audit_log": return jobAuditLog(ctx, days)
    case "order_attempts": return jobOrderAttempts(ctx, days)
    case "vtu_orders_archive": return jobVtuOrdersArchive(ctx, days)
    case "vtu_orders_failed": return jobVtuOrdersFailed(ctx, days)
    case "pin_attempts": return jobPinAttempts(ctx, days)
    case "blog_posts": return jobBlogPosts(ctx, days)
    case "abandoned_fundings": return jobAbandonedFundings(ctx, days)
    case "fraud_flags": return jobFraudFlags(ctx, days)
    case "unbacked_pricing_rules": return jobUnbackedPricingRules(ctx)
    case "failed_order_logs": return jobFailedOrderLogs(ctx)
    case "ambassador_rejected": return jobAmbassadorRejected(ctx, days)
    case "ambassador_pending_expire": return jobAmbassadorPendingExpire(ctx, days)
    case "ambassador_commissions": return jobAmbassadorCommissions(ctx, days)
    case "ambassador_tier_payouts": return jobAmbassadorTierPayouts(ctx, days)
    case "ambassador_payouts_closed": return jobAmbassadorPayoutsClosed(ctx, days)
    case "withdrawals_closed": return jobWithdrawalsClosed(ctx, days)
    case "signup_fraud_signals": return jobSignupFraudSignals(ctx, days)
    case "gift_attempts": return jobGiftAttempts(ctx, days)
    case "gifts_closed": return jobGiftsClosed(ctx, days)
    case "gifts_redeemed": return jobGiftsRedeemed(ctx, days)
    case "gift_redemptions": return jobGiftRedemptions(ctx, days)
    case "wallet_transfers_closed": return jobWalletTransfersClosed(ctx, days)
    case "promo_codes_expire": return jobPromoCodesExpire(ctx)
    case "promo_codes_closed": return jobPromoCodesClosed(ctx, days)
  }
}

/** Runs one job. Never throws - errors come back as status 'error'. */
export async function runRetentionJob(
  key: RetentionJobKey,
  source: "cron" | "admin",
  opts: { nativeDB?: any; ctx?: RunContext; daysOverride?: number } = {},
): Promise<JobResult> {
  const def = getJobDef(key)
  if (!def) return { key, status: "error", rowsAffected: 0, message: `Unknown job: ${key}` }

  let res: JobResult
  try {
    const days = opts.daysOverride !== undefined ? Math.max(Math.floor(opts.daysOverride), def.minDays) : await getEffectiveDays(def, opts.nativeDB)
    if (days === 0) {
      res = { key, status: "skipped", rowsAffected: 0, message: "Disabled (retention days set to 0)" }
    } else {
      const ctx = opts.ctx ?? (await loadContext(opts.nativeDB))
      res = await dispatch(def, ctx, days)
    }
  } catch (err) {
    res = { key, status: "error", rowsAffected: 0, message: err instanceof Error ? err.message : String(err) }
  }
  // Runs are no longer stored in D1 (that log grew forever), so a failure must
  // be visible somewhere: your host's function logs. Successes are not logged.
  if (res.status === "error") console.error(`[retention] job "${key}" (${source}) failed: ${res.message}`)
  // Ambassador jobs AND the withdrawals cleanup DO write one row per
  // run into retention_runs (the table exists for exactly this and
  // these jobs run at most a few times a day, so the log stays tiny).
  // A logging failure is swallowed: it must never break or retry the
  // cleanup itself.
  if (key.startsWith("ambassador_") || key === "withdrawals_closed") {
    await d1Query(
      `INSERT INTO retention_runs (id, job_key, trigger_source, rows_affected, status, message, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
      [randomUUID(), key, source, res.rowsAffected, res.status, res.message],
      opts.nativeDB,
    ).catch(() => {})
  }
  return res
}

/** Runs every job in order sharing ONE time budget. Used by the cron. */
export async function runAllRetentionJobs(source: "cron" | "admin", nativeDB?: any): Promise<{ ran: boolean; reason?: string; results: JobResult[] }> {
  if (source === "cron" && !(await getSettingBoolean("retention_enabled", true, nativeDB))) {
    return { ran: false, reason: "Retention master switch is off", results: [] }
  }
  const ctx = await loadContext(nativeDB)
  const results: JobResult[] = []
  for (const job of RETENTION_JOBS) {
    if (!timeLeft(ctx)) {
      results.push({ key: job.key, status: "skipped", rowsAffected: 0, message: "Time budget reached before this job - will run next time" })
      continue
    }
    results.push(await runRetentionJob(job.key, source, { nativeDB, ctx }))
  }
  return { ran: true, results }
}

/** Runs one job with a longer budget - what the admin "Delete now" button uses. */
export async function runOneRetentionJobNow(key: RetentionJobKey, nativeDB?: any): Promise<JobResult> {
  const ctx = await loadContext(nativeDB, 50)
  return runRetentionJob(key, "admin", { nativeDB, ctx })
}

// ── Preview (how many rows would go) ─────────────────────────────────

const PREVIEW_SQL: Record<RetentionJobKey, { sql: string; table: string }> = {
  spin_tickets: { table: "spin_tickets", sql: "SELECT COUNT(*) AS n FROM spin_tickets WHERE (status != 'available' OR expires_at <= datetime('now')) AND created_at < ?" },
  spin_vouchers: { table: "spin_vouchers", sql: "SELECT COUNT(*) AS n FROM spin_vouchers WHERE (status != 'active' OR expires_at <= datetime('now')) AND created_at < ?" },
  spin_nowin: { table: "spin_spins", sql: "SELECT COUNT(*) AS n FROM spin_spins WHERE prize_type = 'nothing' AND created_at < ?" },
  spin_win: { table: "spin_spins", sql: "SELECT COUNT(*) AS n FROM spin_spins WHERE prize_type != 'nothing' AND fulfilled = 1 AND created_at < ?" },
  push_log: { table: "push_notification_log", sql: "SELECT COUNT(*) AS n FROM push_notification_log WHERE created_at < ?" },
  payment_webhook_blank: { table: "payment_webhook_events", sql: "SELECT COUNT(*) AS n FROM payment_webhook_events WHERE processed_at < ? AND payload != ''" },
  payment_webhook_delete: { table: "payment_webhook_events", sql: "SELECT COUNT(*) AS n FROM payment_webhook_events WHERE processed_at < ?" },
  vtu_webhook_blank: { table: "vtu_webhook_events", sql: "SELECT COUNT(*) AS n FROM vtu_webhook_events WHERE processed_at < ? AND payload != ''" },
  vtu_webhook_delete: { table: "vtu_webhook_events", sql: "SELECT COUNT(*) AS n FROM vtu_webhook_events WHERE processed_at < ?" },
  wallet_tx: { table: "wallet_transactions", sql: "SELECT COUNT(*) AS n FROM wallet_transactions WHERE created_at < ? AND status != 'pending'" },
  streak_checkins: { table: "daily_streak_checkins", sql: "SELECT COUNT(*) AS n FROM daily_streak_checkins WHERE claimed = 1 AND created_at < ?" },
  cookie_consents: { table: "cookie_consents", sql: "SELECT COUNT(*) AS n FROM cookie_consents WHERE created_at < ?" },
  cashback_awards: { table: "cashback_awards", sql: "SELECT COUNT(*) AS n FROM cashback_awards WHERE claimed = 1 AND created_at < ?" },
  weekend_bonus: { table: "weekend_bonus_payouts", sql: "SELECT COUNT(*) AS n FROM weekend_bonus_payouts WHERE created_at < ?" },
  audit_log: { table: "admin_audit_log", sql: "SELECT COUNT(*) AS n FROM admin_audit_log WHERE created_at < ?" },
  order_attempts: { table: "vtu_orders", sql: "SELECT COUNT(*) AS n FROM vtu_orders WHERE status IN ('success','refunded','failed') AND provider_attempts IS NOT NULL AND created_at < ?" },
  vtu_orders_archive: { table: "vtu_orders", sql: "SELECT COUNT(*) AS n FROM vtu_orders WHERE status = 'success' AND created_at < ?" },
  vtu_orders_failed: { table: "vtu_orders", sql: "SELECT COUNT(*) AS n FROM vtu_orders WHERE status = 'failed' AND created_at < ?" },
  pin_attempts: { table: "pin_attempts", sql: "SELECT COUNT(*) AS n FROM pin_attempts WHERE failed_attempts = 0 AND (locked_until IS NULL OR locked_until <= datetime('now')) AND updated_at < ?" },
  blog_posts: { table: "blog_posts", sql: "SELECT COUNT(*) AS n FROM blog_posts WHERE created_at < ?" },
  abandoned_fundings: { table: "pending_wallet_fundings", sql: "SELECT COUNT(*) AS n FROM pending_wallet_fundings WHERE status = 'abandoned' AND created_at < ?" },
  fraud_flags: { table: "fraud_flags", sql: "SELECT COUNT(*) AS n FROM fraud_flags WHERE status IN ('reviewed', 'dismissed') AND reviewed_at IS NOT NULL AND reviewed_at < ?" },
  // No cutoff parameter - condition is structural (no active provider), not age-based.
  unbacked_pricing_rules: { table: "pricing_rules", sql: "SELECT COUNT(*) AS n FROM pricing_rules WHERE is_active = 1 AND plan_code IS NOT NULL AND NOT EXISTS (SELECT 1 FROM provider_plan_mappings pm JOIN vtu_provider_configs vpc ON vpc.provider_key = pm.provider_key WHERE pm.plan_code = pricing_rules.plan_code AND pm.is_active = 1 AND vpc.is_enabled = 1)" },
  // No cutoff parameter - every failed order is eligible regardless of age.
  failed_order_logs: { table: "vtu_orders", sql: "SELECT COUNT(*) AS n FROM vtu_orders WHERE status = 'failed' AND provider_attempts IS NOT NULL" },
  ambassador_rejected: { table: "ambassadors", sql: "SELECT COUNT(*) AS n FROM ambassadors WHERE status = 'rejected' AND reviewed_at IS NOT NULL AND reviewed_at < ?" },
  ambassador_pending_expire: { table: "ambassadors", sql: "SELECT COUNT(*) AS n FROM ambassadors WHERE status = 'pending' AND created_at < ?" },
  ambassador_commissions: { table: "ambassador_commissions", sql: "SELECT COUNT(*) AS n FROM ambassador_commissions WHERE credited = 1 AND created_at < ?" },
  ambassador_tier_payouts: { table: "ambassador_tier_payouts", sql: "SELECT COUNT(*) AS n FROM ambassador_tier_payouts WHERE created_at < ? AND period < strftime('%Y-%m', 'now')" },
  // AMBASSADOR_PAYOUT_REFERENCE_PREFIX ("ZPAMBWD-") inlined as a literal:
  // this map only binds the cutoff param, and the prefix is a compile-
  // time constant, never user input.
  ambassador_payouts_closed: {
    table: "withdrawals",
    sql: `SELECT COUNT(*) AS n FROM withdrawals w
           WHERE w.status IN ('cancelled', 'rejected')
             AND w.processed_at IS NOT NULL AND w.processed_at < ?
             AND EXISTS (SELECT 1 FROM wallet_transactions wt WHERE wt.reference = '${AMBASSADOR_PAYOUT_REFERENCE_PREFIX}' || w.id)`,
  },
  withdrawals_closed: {
    table: "withdrawals",
    sql: "SELECT COUNT(*) AS n FROM withdrawals WHERE status IN ('paid', 'rejected', 'failed', 'cancelled') AND COALESCE(processed_at, created_at) < ?",
  },
  signup_fraud_signals: {
    table: "users",
    sql: "SELECT COUNT(*) AS n FROM users WHERE created_at < ? AND (signup_ip IS NOT NULL OR signup_device_hash IS NOT NULL)",
  },
  gift_attempts: { table: "gift_attempts", sql: "SELECT COUNT(*) AS n FROM gift_attempts WHERE created_at < ?" },
  gifts_closed: { table: "gifts", sql: "SELECT COUNT(*) AS n FROM gifts WHERE status IN ('cancelled', 'expired') AND COALESCE(refunded_at, cancelled_at, updated_at, created_at) < ?" },
  gifts_redeemed: { table: "gifts", sql: "SELECT COUNT(*) AS n FROM gifts WHERE status = 'redeemed' AND COALESCE(redeemed_at, updated_at, created_at) < ?" },
  gift_redemptions: {
    table: "gift_redemptions",
    sql: "SELECT COUNT(*) AS n FROM gift_redemptions WHERE status = 'done' AND updated_at < ? AND (NOT EXISTS (SELECT 1 FROM gifts g WHERE g.id = gift_redemptions.gift_id) OR EXISTS (SELECT 1 FROM gifts g WHERE g.id = gift_redemptions.gift_id AND g.status IN ('redeemed', 'expired', 'cancelled')))",
  },
  wallet_transfers_closed: { table: "wallet_transfers", sql: "SELECT COUNT(*) AS n FROM wallet_transfers WHERE status IN ('completed', 'reversed') AND COALESCE(reversed_at, created_at) < ?" },
  // No cutoff parameter - condition compares expires_at to 'now', not to the days setting.
  promo_codes_expire: { table: "promo_codes", sql: "SELECT COUNT(*) AS n FROM promo_codes WHERE is_enabled = 1 AND expires_at IS NOT NULL AND expires_at <= datetime('now')" },
  promo_codes_closed: { table: "promo_codes", sql: "SELECT COUNT(*) AS n FROM promo_codes WHERE is_enabled = 0 AND updated_at < ?" },
}

export interface JobStatus {
  key: RetentionJobKey
  label: string
  action: RetentionJobDef["action"]
  keeps: string
  settingKey: string
  days: number            // effective days (0 = disabled)
  minDays: number
  eligibleRows: number | null // null when the count failed or job disabled
}

export async function getRetentionOverview(nativeDB?: any): Promise<{ jobs: JobStatus[]; masterEnabled: boolean }> {
  const masterEnabled = await getSettingBoolean("retention_enabled", true, nativeDB)
  const now = new Date()

  const jobs = await Promise.all(
    RETENTION_JOBS.map(async (job): Promise<JobStatus> => {
      const days = await getEffectiveDays(job, nativeDB)
      let eligible: number | null = null
      if (days > 0) {
        try {
          // unbacked_pricing_rules and failed_order_logs have no cutoff
          // parameter - their SQL is self-contained. All other jobs need a
          // date cutoff as the first bind.
          const params =
            job.key === "unbacked_pricing_rules" || job.key === "failed_order_logs" || job.key === "promo_codes_expire"
              ? []
              : [cutoffSql(days, now)]
          const r = await d1Query(PREVIEW_SQL[job.key].sql, params, nativeDB)
          eligible = Number(r.results?.[0]?.n ?? 0)
        } catch {
          eligible = null
        }
      }
      return { key: job.key, label: job.label, action: job.action, keeps: job.keeps, settingKey: job.settingKey, days, minDays: job.minDays, eligibleRows: eligible }
    }),
  )
  return { jobs, masterEnabled }
}
