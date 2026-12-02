// app/api/admin/ambassadors/tier-payouts/route.ts
// Run the monthly tier payout job (runMonthlyAmbassadorTierPayouts) for
// a chosen 'YYYY-MM' period, weekend-bonus style: admin-triggered,
// idempotent per (ambassador, tier, period) — re-running the same month
// only pays what is missing. The period is capped to the last 2 months:
// going further back would re-open periods whose double-pay guard rows
// the retention job may already have archived.

import { NextRequest, NextResponse } from "next/server"
import { randomUUID } from "crypto"
import { requireAdmin } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"
import { runMonthlyAmbassadorTierPayouts, currentPeriodKey } from "@/src/services/ambassador"

function monthsBetween(periodA: string, periodB: string): number {
  const [ay, am] = periodA.split("-").map(Number)
  const [by, bm] = periodB.split("-").map(Number)
  return (ay - by) * 12 + (am - bm)
}

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const { period } = await req.json()
    if (typeof period !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
      return NextResponse.json({ error: "period must be in YYYY-MM format" }, { status: 400 })
    }

    const current = currentPeriodKey()
    const diff = monthsBetween(current, period)
    if (diff < 0) {
      return NextResponse.json({ error: "You cannot run payouts for a future month" }, { status: 400 })
    }
    if (diff > 2) {
      return NextResponse.json(
        { error: "Payouts can only be run for the current or one of the last two months (older periods may already be archived)" },
        { status: 400 },
      )
    }

    const result = await runMonthlyAmbassadorTierPayouts(period)

    try {
      await d1Query(
        `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, before_json, after_json)
         VALUES (?, ?, 'ambassador.tier_payout_run', 'ambassador_tier_payouts', ?, NULL, ?)`,
        [randomUUID(), auth.uid, period, JSON.stringify(result)],
      )
    } catch (err) {
      console.error("[admin/ambassadors/tier-payouts] audit log write failed:", err)
    }

    if (!result.ran) {
      return NextResponse.json({ success: false, message: result.reason ?? "Payout run skipped" }, { status: 400 })
    }
    return NextResponse.json({
      success: true,
      period: result.period,
      paidCount: result.paidCount,
      skippedCount: result.skippedCount,
      totalKobo: result.totalKobo,
      details: result.details,
      message: `Paid ${result.paidCount} tier bonus(es) for ${result.period} (${result.skippedCount} already paid).`,
    })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Payout run failed" }, { status: 500 })
  }
}
