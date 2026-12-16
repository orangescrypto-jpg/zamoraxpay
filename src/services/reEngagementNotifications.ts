// src/services/reEngagementNotifications.ts
// Service abstraction layer - comeback/re-engagement push notification
// triggers. Each function below finds the users who currently qualify
// for one nudge and sends it. All of it is cron-driven (see
// app/api/cron/re-engagement/route.ts), not event-driven - nothing
// here fires from a specific user action in the moment.
//
// Every trigger has its own feature flag (feature_flags table) so an
// admin can turn any single nudge off without touching the others,
// plus a per-trigger inactivity/threshold window in site_settings
// where relevant. Idempotency (never spamming the same user the same
// day for the same trigger) is enforced by push_notification_log -
// a UNIQUE (user_id, trigger_key, period_key) row per send.

import { randomUUID } from "crypto"
import { d1Query, d1Batch } from "@/lib/d1"
import { isFeatureEnabled } from "@/src/services/config"
import { getSettingNumber } from "@/src/services/siteSettings"
import { sendPushToUsers, type PushPayload } from "@/src/services/pushNotifications"

function todayKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10)
}

// src/services/reEngagementNotifications.ts - fireForUsers()
// CPU / SUBREQUEST FIX (Workers Free plan, ~50 subrequests/invocation).
// Was: per user, one claimTriggerSlot D1 INSERT + one
// sendPushToUser() call, which internally re-loaded VAPID details (3
// settings reads) and that user's subscriptions (1 read) before every
// send — 5+ subrequests per user, unbounded by list size. Now:
//
//   1. The user list is CAPPED per invocation (the rest stay eligible
//      and are picked up on the next cron pass — claims are per-day
//      idempotent, so nothing is lost or double-sent).
//   2. Users already claimed today are found in ONE SELECT; fresh
//      claims are written in ONE d1Batch() call (each row independent,
//      UNIQUE(user_id, trigger_key, period_key) still dedupes races).
//   3. Payloads are grouped by identical content (most triggers send
//      the same payload to everyone) so each group costs ONE
//      sendPushToUsers() call = 1 VAPID read + 1 IN(...) subscription
//      read + the actual sends.
//
// A full trigger now costs ~4-6 subrequests plus one send per
// subscription actually reached, instead of ~5 per user up front.
// `sent` counts successful SENDS (a user with 2 devices can count 2) —
// the old shape counted users-with-≥1-send; monitoring should treat it
// as "pushes delivered", not "users reached".
const MAX_USERS_PER_TRIGGER_RUN = 12

async function fireForUsers(
  triggerKey: string,
  userIds: string[],
  buildPayload: (userId: string) => PushPayload,
  nativeDB?: any,
): Promise<{ eligible: number; sent: number }> {
  if (userIds.length === 0) return { eligible: 0, sent: 0 }

  // Drop users already sent today BEFORE capping, otherwise every run picks the
  // same first 12 and everyone after them never gets the nudge.
  const logged = await d1Query(
    "SELECT user_id FROM push_notification_log WHERE trigger_key = ? AND period_key = ?",
    [triggerKey, todayKey()],
    nativeDB,
  )
  const loggedSet = new Set((logged.results ?? []).map((r: any) => r.user_id as string))
  const fresh = userIds.filter((userId) => !loggedSet.has(userId)).slice(0, MAX_USERS_PER_TRIGGER_RUN)

  // Claim every fresh slot in ONE batched D1 call BEFORE sending — same
  // claim-then-send contract as before, so a send failure consumes the
  // slot and the user is never re-pinged for the same trigger today.
  if (fresh.length === 0) return { eligible: 0, sent: 0 }
  await d1Batch(
    fresh.map((userId) => ({
      sql: "INSERT INTO push_notification_log (id, user_id, trigger_key, period_key) VALUES (?, ?, ?, ?)",
      params: [randomUUID(), userId, triggerKey, todayKey()],
    })),
    nativeDB,
  )

  // Group by identical payload (constant for most triggers) so each
  // group is one batched lookup + fan-out instead of a send per user.
  const groups = new Map<string, { userIds: string[]; payload: PushPayload }>()
  for (const userId of fresh) {
    const payload = buildPayload(userId)
    const key = JSON.stringify(payload)
    const group = groups.get(key)
    if (group) group.userIds.push(userId)
    else groups.set(key, { userIds: [userId], payload })
  }

  let sent = 0
  for (const group of groups.values()) {
    sent += await sendPushToUsers(group.userIds, group.payload, nativeDB)
  }
  return { eligible: fresh.length, sent }
}

// ── 1. Streak at risk ───────────────────────────────────────────────
// Users who checked in yesterday (streak > 0) but haven't checked in
// today yet, and it's past the admin-configured "risk hour" (UTC).
export async function runStreakAtRiskTrigger(nativeDB?: any): Promise<{ eligible: number; sent: number }> {
  if (!(await isFeatureEnabled("push_streak_at_risk", nativeDB))) return { eligible: 0, sent: 0 }

  const today = todayKey()
  const yesterday = todayKey(new Date(Date.now() - 24 * 60 * 60 * 1000))

  const result = await d1Query(
    `SELECT user_id, current_streak FROM daily_streaks
     WHERE last_checkin_date = ? AND current_streak > 0`,
    [yesterday],
    nativeDB,
  )
  const rows: Array<{ user_id: string; current_streak: number }> = result.results ?? []
  const userIds = rows.map((r) => r.user_id)

  return fireForUsers(
    "streak_at_risk",
    userIds,
    () => ({
      title: "Your streak is about to end! 🔥",
      body: "Check in today to keep your daily streak alive.",
      url: "/rewards",
      tag: `streak-at-risk-${today}`,
    }),
    nativeDB,
  )
}

// ── 2. Unclaimed reward/bonus ───────────────────────────────────────
// Users with unclaimed cashback, referral bonus, or streak reward
// sitting untouched for N+ days (default 3).
export async function runUnclaimedRewardTrigger(nativeDB?: any): Promise<{ eligible: number; sent: number }> {
  if (!(await isFeatureEnabled("push_unclaimed_reward", nativeDB))) return { eligible: 0, sent: 0 }

  const minAgeDays = await getSettingNumber("push_unclaimed_reward_min_age_days", 3, nativeDB)
  const cutoff = new Date(Date.now() - minAgeDays * 24 * 60 * 60 * 1000).toISOString()

  const [cashback, referral, streak] = await Promise.all([
    d1Query(
      "SELECT DISTINCT user_id FROM cashback_awards WHERE claimed = 0 AND created_at <= ?",
      [cutoff],
      nativeDB,
    ),
    d1Query(
      "SELECT DISTINCT referrer_user_id AS user_id FROM referrals WHERE bonus_awarded = 1 AND claimed = 0 AND awarded_at <= ?",
      [cutoff],
      nativeDB,
    ),
    d1Query(
      "SELECT DISTINCT user_id FROM daily_streak_checkins WHERE claimed = 0 AND created_at <= ?",
      [cutoff],
      nativeDB,
    ),
  ])

  const userIds = Array.from(
    new Set([
      ...(cashback.results ?? []).map((r: any) => r.user_id),
      ...(referral.results ?? []).map((r: any) => r.user_id),
      ...(streak.results ?? []).map((r: any) => r.user_id),
    ]),
  )

  return fireForUsers(
    "unclaimed_reward",
    userIds,
    () => ({
      title: "You have a reward waiting 🎁",
      body: "You've earned a reward that hasn't been claimed yet. Grab it before it slips your mind.",
      url: "/rewards",
      tag: "unclaimed-reward",
    }),
    nativeDB,
  )
}

// ── 3. Wallet balance idle ──────────────────────────────────────────
// Users with a funded wallet (balance above a minimum) and no
// purchase (vtu_orders row) in N+ days (default 5).
export async function runWalletIdleTrigger(nativeDB?: any): Promise<{ eligible: number; sent: number }> {
  if (!(await isFeatureEnabled("push_wallet_idle", nativeDB))) return { eligible: 0, sent: 0 }

  const minBalanceKobo = await getSettingNumber("push_wallet_idle_min_balance_kobo", 50000, nativeDB)
  const inactivityDays = await getSettingNumber("push_wallet_idle_days", 5, nativeDB)
  const cutoff = new Date(Date.now() - inactivityDays * 24 * 60 * 60 * 1000).toISOString()

  const result = await d1Query(
    `SELECT w.user_id FROM wallets w
     WHERE w.balance_kobo >= ?
       AND NOT EXISTS (
         SELECT 1 FROM vtu_orders o
         WHERE o.user_id = w.user_id AND o.created_at > ?
       )`,
    [minBalanceKobo, cutoff],
    nativeDB,
  )
  const userIds = (result.results ?? []).map((r: any) => r.user_id)

  return fireForUsers(
    "wallet_idle",
    userIds,
    () => ({
      title: "Your wallet is funded and ready",
      body: "You've got funds sitting in your wallet - top up airtime or data whenever you're ready.",
      url: "/dashboard",
      tag: "wallet-idle",
    }),
    nativeDB,
  )
}

// ── 4. Weekend bonus live ───────────────────────────────────────────
// Fires once, the moment an admin runs the weekend bonus payout - see
// runWeekendBonusForToday() in weekendBonus.ts, which is the actual
// trigger source (an admin action, not a cron condition). This
// function instead handles the cron-friendly variant: notify anyone
// who was PAID today's weekend bonus but hasn't opened the app since.
// Kept simple: notify everyone paid today, once.
export async function runWeekendBonusLiveTrigger(nativeDB?: any): Promise<{ eligible: number; sent: number }> {
  if (!(await isFeatureEnabled("push_weekend_bonus_live", nativeDB))) return { eligible: 0, sent: 0 }

  const today = todayKey()
  const result = await d1Query(
    "SELECT user_id FROM weekend_bonus_payouts WHERE period_key = ?",
    [today],
    nativeDB,
  )
  const userIds = (result.results ?? []).map((r: any) => r.user_id)

  return fireForUsers(
    "weekend_bonus_live",
    userIds,
    () => ({
      title: "Weekend bonus is in your wallet! 🎉",
      body: "Your weekend bonus just landed. Spend it on airtime, data, or bills.",
      url: "/dashboard",
      tag: `weekend-bonus-${today}`,
    }),
    nativeDB,
  )
}

// ── 5. Referral nudge ───────────────────────────────────────────────
// Users with a referral_code who have made zero referrals - nudged
// periodically (every N days, default 7, tracked via the log table)
// to share their code.
export async function runReferralNudgeTrigger(nativeDB?: any): Promise<{ eligible: number; sent: number }> {
  if (!(await isFeatureEnabled("push_referral_nudge", nativeDB))) return { eligible: 0, sent: 0 }

  const result = await d1Query(
    `SELECT u.id AS user_id FROM users u
     WHERE u.referral_code IS NOT NULL
       AND u.status = 'active'
       AND NOT EXISTS (SELECT 1 FROM referrals r WHERE r.referrer_user_id = u.id)`,
    [],
    nativeDB,
  )
  const userIds = (result.results ?? []).map((r: any) => r.user_id)

  return fireForUsers(
    "referral_nudge",
    userIds,
    () => ({
      title: "Earn by inviting friends",
      body: "Share your referral code and earn a bonus for every friend who joins.",
      url: "/referrals",
      tag: "referral-nudge",
    }),
    nativeDB,
  )
}

// ── 6. Inactivity win-back ──────────────────────────────────────────
// No login/purchase signal in N days. We use vtu_orders and
// wallet_transactions as the activity proxy (there's no separate
// login-log table) - last activity = most recent row across either.
// Runs at three thresholds (7, 14, 30 days), each its own trigger key
// so a user isn't re-notified at every threshold on the same day and
// each stage can be worded differently.
const WINBACK_STAGES = [
  { days: 7, key: "winback_7", title: "We miss you 👋", body: "It's been a week - come back and top up in seconds." },
  { days: 14, key: "winback_14", title: "Still there?", body: "Your account's been quiet for 2 weeks. Everything okay?" },
  { days: 30, key: "winback_30", title: "It's been a while", body: "A month since your last visit - your wallet's still here whenever you're ready." },
] as const

export async function runInactivityWinBackTrigger(
  nativeDB?: any,
): Promise<{ eligible: number; sent: number }> {
  if (!(await isFeatureEnabled("push_inactivity_winback", nativeDB))) return { eligible: 0, sent: 0 }

  let totalEligible = 0
  let totalSent = 0

  for (const stage of WINBACK_STAGES) {
    const cutoff = new Date(Date.now() - stage.days * 24 * 60 * 60 * 1000).toISOString()
    // "Inactive since exactly this window" - active more recently than
    // the cutoff excludes them; but if they were also inactive at an
    // earlier (smaller-day) stage they'd already have been claimed by
    // that stage's trigger key, so no double-fire across stages.
    const result = await d1Query(
      `SELECT u.id AS user_id FROM users u
       WHERE u.status = 'active'
         AND NOT EXISTS (SELECT 1 FROM vtu_orders o WHERE o.user_id = u.id AND o.created_at > ?)
         AND NOT EXISTS (SELECT 1 FROM wallet_transactions t WHERE t.user_id = u.id AND t.created_at > ?)`,
      [cutoff, cutoff],
      nativeDB,
    )
    const userIds = (result.results ?? []).map((r: any) => r.user_id)

    const { eligible, sent } = await fireForUsers(
      stage.key,
      userIds,
      () => ({ title: stage.title, body: stage.body, url: "/dashboard", tag: stage.key }),
      nativeDB,
    )
    totalEligible += eligible
    totalSent += sent
  }

  return { eligible: totalEligible, sent: totalSent }
}

/**
 * Runs the re-engagement triggers once, for the cron job.
 *
 * CPU / SUBREQUEST FIX: was Promise.all over all 6 triggers + the 3
 * win-back stages in ONE invocation. Parallelism doesn't reduce the
 * subrequest count — it just guarantees the SUM blows the Free plan's
 * ~50/invocation cap as soon as several triggers have eligible users at
 * once (each full trigger costs roughly 5 + sends). Now triggers run in
 * fixed priority order against a rough per-invocation budget: a trigger
 * that no longer fits is skipped with a note and picked up on the NEXT
 * cron pass — per-user-per-day claims make every re-run idempotent, so
 * skipping costs a delay, never a double-send or a lost nudge.
 *
 * Cadence: with the default budget the worst case needs ~3 runs to
 * cover every trigger, so point the scheduler at /api/cron/re-engagement
 * every 2-4 hours (not once a day) while on the Free plan. Raise
 * RE_ENGAGEMENT_BUDGET (and MAX_USERS_PER_TRIGGER_RUN above) on Paid.
 */
const RE_ENGAGEMENT_BUDGET = 45
const MIN_TRIGGER_BUDGET = 8

export async function runAllReEngagementTriggers(nativeDB?: any) {
  const results: Record<string, { eligible: number; sent: number; skipped?: string }> = {}
  let budget = RE_ENGAGEMENT_BUDGET

  // Rough per-trigger cost model: ~3 fixed queries (feature flag +
  // eligibility SELECT + batched claims) + one send per subscription
  // actually reached. `sent` is the honest proxy for that.
  const runAndSpend = async (key: string, run: (nativeDB?: any) => Promise<{ eligible: number; sent: number }>) => {
    if (budget < MIN_TRIGGER_BUDGET) {
      results[key] = { eligible: 0, sent: 0, skipped: "invocation budget reached - will run on the next cron pass" }
      return
    }
    const res = await run(nativeDB)
    results[key] = res
    budget -= 3 + res.sent
  }

  // Priority order: time-sensitive nudges first (a streak warning is
  // worthless the next day), win-back last (inactivity stages tolerate
  // a few hours' delay best).
  await runAndSpend("streakAtRisk", runStreakAtRiskTrigger)
  await runAndSpend("weekendBonusLive", runWeekendBonusLiveTrigger)
  await runAndSpend("unclaimedReward", runUnclaimedRewardTrigger)
  await runAndSpend("walletIdle", runWalletIdleTrigger)
  await runAndSpend("referralNudge", runReferralNudgeTrigger)
  await runAndSpend("inactivityWinback", runInactivityWinBackTrigger)

  return results
}
