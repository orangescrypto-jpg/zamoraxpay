// app/api/admin/ambassadors/route.ts
// Admin control for the Ambassador Program.
//
//   GET  -> everything /admin/ambassadors renders in one payload:
//           pending applications (full form answers), the approved/
//           suspended list with per-ambassador stats (lifetime
//           commission incl. archived rollup, tier bonuses, referrals
//           this month, withdrawn/pending payout totals), the platform
//           defaults, and the tier table.
//   POST -> { ambassadorId, decision: 'approved'|'rejected', reason? }
//           reviews an application. Rejection REQUIRES a reason; the
//           applicant sees it and can re-apply at any time.
//
// requireAdmin (money-adjacent program control), and every write lands
// in admin_audit_log like the rest of the admin panel.

import { NextRequest, NextResponse } from "next/server"
import { randomUUID } from "crypto"
import { requireAdmin } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"
import {
  reviewAmbassadorApplication,
  currentPeriodKey,
  AMBASSADOR_PAYOUT_REFERENCE_PREFIX,
} from "@/src/services/ambassador"

async function audit(adminId: string, action: string, targetId: string | null, before: unknown, after: unknown) {
  try {
    await d1Query(
      `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, before_json, after_json)
       VALUES (?, ?, ?, 'ambassadors', ?, ?, ?)`,
      [randomUUID(), adminId, action, targetId, before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after)],
    )
  } catch (err) {
    console.error("[admin/ambassadors] audit log write failed:", err)
  }
}

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const period = currentPeriodKey()

    const [pendingRes, listRes, commissionLive, commissionArchived, tierTotals, payoutStats, referralCounts, defaultsRes, tiersRes] =
      await Promise.all([
        d1Query(
          `SELECT a.id, a.user_id, a.application, a.created_at, u.full_name, u.email, u.phone
             FROM ambassadors a JOIN users u ON u.id = a.user_id
            WHERE a.status = 'pending'
            ORDER BY a.created_at ASC`,
        ),
        d1Query(
          `SELECT a.*, u.full_name, u.email, u.phone
             FROM ambassadors a JOIN users u ON u.id = a.user_id
            WHERE a.status IN ('approved', 'suspended')
            ORDER BY a.updated_at DESC`,
        ),
        d1Query(
          `SELECT ambassador_user_id, COALESCE(SUM(amount_kobo), 0) AS total
             FROM ambassador_commissions WHERE credited = 1 GROUP BY ambassador_user_id`,
        ),
        d1Query(`SELECT user_id, total_commission_kobo FROM ambassador_commission_rollup`),
        d1Query(
          `SELECT ambassador_user_id, COALESCE(SUM(bonus_kobo), 0) AS total
             FROM ambassador_tier_payouts GROUP BY ambassador_user_id`,
        ),
        d1Query(
          `SELECT w.user_id,
                  COALESCE(SUM(CASE WHEN w.status IN ('paid', 'approved') THEN w.amount_kobo ELSE 0 END), 0) AS withdrawn_kobo,
                  COALESCE(SUM(CASE WHEN w.status = 'pending' THEN w.amount_kobo ELSE 0 END), 0) AS pending_kobo
             FROM withdrawals w
            WHERE EXISTS (SELECT 1 FROM wallet_transactions wt WHERE wt.reference = ? || w.id)
            GROUP BY w.user_id`,
          [AMBASSADOR_PAYOUT_REFERENCE_PREFIX],
        ),
        d1Query(
          `SELECT referrer_user_id, COUNT(*) AS count FROM referrals
            WHERE bonus_awarded = 1 AND awarded_at LIKE ?
            GROUP BY referrer_user_id`,
          [`${period}%`],
        ),
        d1Query(`SELECT key, value FROM site_settings WHERE key IN ('ambassador_commission_pct', 'ambassador_flat_bonus_kobo', 'ambassador_commission_window_days')`),
        d1Query(`SELECT * FROM ambassador_tiers ORDER BY min_referrals_per_month ASC`),
      ])

    const commissionLiveMap = new Map<string, number>()
    for (const r of commissionLive.results ?? []) commissionLiveMap.set(r.ambassador_user_id, r.total)
    const commissionArchivedMap = new Map<string, number>()
    for (const r of commissionArchived.results ?? []) commissionArchivedMap.set(r.user_id, Number(r.total_commission_kobo) || 0)
    const tierMap = new Map<string, number>()
    for (const r of tierTotals.results ?? []) tierMap.set(r.ambassador_user_id, r.total)
    const payoutMap = new Map<string, { withdrawn: number; pending: number }>()
    for (const r of payoutStats.results ?? []) payoutMap.set(r.user_id, { withdrawn: r.withdrawn_kobo, pending: r.pending_kobo })
    const referralMap = new Map<string, number>()
    for (const r of referralCounts.results ?? []) referralMap.set(r.referrer_user_id, r.count)

    const defaultsRaw = Object.fromEntries((defaultsRes.results ?? []).map((r: any) => [r.key, r.value]))
    // Platform defaults fetched ONCE; per-ambassador effective rates are
    // computed inline (override ?? platform default) so the list stays
    // free of N+1 setting queries.
    const platformCommissionPct = Number(defaultsRaw.ambassador_commission_pct ?? 2.5)
    const platformFlatBonusKobo = Number(defaultsRaw.ambassador_flat_bonus_kobo ?? 20000)

    const pending = (pendingRes.results ?? []).map((row: any) => {
      let application: unknown = null
      try {
        application = JSON.parse(row.application)
      } catch {
        application = null
      }
      return {
        id: row.id,
        userId: row.user_id,
        fullName: row.full_name,
        email: row.email,
        phone: row.phone,
        application,
        createdAt: row.created_at,
      }
    })

    const ambassadors = (listRes.results ?? []).map((row: any) => {
      const payouts = payoutMap.get(row.user_id) ?? { withdrawn: 0, pending: 0 }
      return {
        id: row.id,
        userId: row.user_id,
        fullName: row.full_name,
        email: row.email,
        phone: row.phone,
        status: row.status,
        canWithdraw: row.can_withdraw === 1,
        commissionPctOverride: row.commission_pct_override,
        flatBonusKoboOverride: row.flat_bonus_kobo_override,
        commissionPct: row.commission_pct_override ?? platformCommissionPct,
        flatBonusKobo: row.flat_bonus_kobo_override ?? platformFlatBonusKobo,
        lifetimeCommissionKobo: (commissionLiveMap.get(row.user_id) ?? 0) + (commissionArchivedMap.get(row.user_id) ?? 0),
        tierBonusesKobo: tierMap.get(row.user_id) ?? 0,
        referralsThisMonth: referralMap.get(row.user_id) ?? 0,
        withdrawnKobo: payouts.withdrawn,
        pendingPayoutsKobo: payouts.pending,
        reviewedAt: row.reviewed_at,
        updatedAt: row.updated_at,
      }
    })

    const defaults = {
      commissionPct: Number(defaultsRaw.ambassador_commission_pct ?? 2.5),
      flatBonusKobo: Number(defaultsRaw.ambassador_flat_bonus_kobo ?? 20000),
      windowDays: Number(defaultsRaw.ambassador_commission_window_days ?? 0),
    }

    const tiers = (tiersRes.results ?? []).map((t: any) => ({
      id: t.id,
      label: t.label,
      minReferrals: t.min_referrals_per_month,
      bonusKobo: t.bonus_kobo,
      isEnabled: t.is_enabled === 1,
    }))

    return NextResponse.json({ pending, ambassadors, defaults, tiers })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to load ambassadors" }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const { ambassadorId, decision, reason } = await req.json()
    if (!ambassadorId || (decision !== "approved" && decision !== "rejected")) {
      return NextResponse.json({ error: "ambassadorId and decision ('approved' or 'rejected') are required" }, { status: 400 })
    }
    if (decision === "rejected" && !(reason && String(reason).trim())) {
      return NextResponse.json({ error: "A rejection reason is required" }, { status: 400 })
    }

    await reviewAmbassadorApplication(ambassadorId, decision, auth.uid, reason ?? null)
    await audit(auth.uid, "ambassador.review", ambassadorId, null, { decision, reason: reason ?? null })

    return NextResponse.json({ success: true, message: decision === "approved" ? "Ambassador approved." : "Application rejected." })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Review failed" }, { status: 400 })
  }
}
