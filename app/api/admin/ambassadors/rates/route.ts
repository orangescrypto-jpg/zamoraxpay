// app/api/admin/ambassadors/rates/route.ts
// Per-ambassador overrides: flat first-purchase bonus (kobo), ongoing
// commission %, and the can-withdraw gate. null clears an override so
// the ambassador falls back to the platform defaults. This adjusts the
// knobs only — status changes (suspend/activate) live on /toggle.

import { NextRequest, NextResponse } from "next/server"
import { randomUUID } from "crypto"
import { requireAdmin } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"
import { setAmbassadorRates } from "@/src/services/ambassador"

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const { ambassadorId, flatBonusKoboOverride, commissionPctOverride, canWithdraw } = await req.json()
    if (!ambassadorId) return NextResponse.json({ error: "ambassadorId is required" }, { status: 400 })

    const rates: { flatBonusKoboOverride?: number | null; commissionPctOverride?: number | null; canWithdraw?: boolean } = {}

    if (flatBonusKoboOverride !== undefined) {
      if (flatBonusKoboOverride !== null && (!Number.isInteger(flatBonusKoboOverride) || flatBonusKoboOverride < 0)) {
        return NextResponse.json({ error: "flatBonusKoboOverride must be null (use default) or a non-negative integer" }, { status: 400 })
      }
      rates.flatBonusKoboOverride = flatBonusKoboOverride
    }

    if (commissionPctOverride !== undefined) {
      if (commissionPctOverride !== null && (!Number.isFinite(commissionPctOverride) || commissionPctOverride < 0 || commissionPctOverride > 100)) {
        return NextResponse.json({ error: "commissionPctOverride must be null (use default) or between 0 and 100" }, { status: 400 })
      }
      rates.commissionPctOverride = commissionPctOverride
    }

    if (canWithdraw !== undefined) {
      if (typeof canWithdraw !== "boolean") {
        return NextResponse.json({ error: "canWithdraw must be a boolean" }, { status: 400 })
      }
      rates.canWithdraw = canWithdraw
    }

    if (Object.keys(rates).length === 0) {
      return NextResponse.json({ error: "Nothing to update: pass flatBonusKoboOverride, commissionPctOverride and/or canWithdraw" }, { status: 400 })
    }

    await setAmbassadorRates(ambassadorId, rates)

    try {
      await d1Query(
        `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, before_json, after_json)
         VALUES (?, ?, 'ambassador.rates', 'ambassadors', ?, NULL, ?)`,
        [randomUUID(), auth.uid, ambassadorId, JSON.stringify(rates)],
      )
    } catch (err) {
      console.error("[admin/ambassadors/rates] audit log write failed:", err)
    }

    return NextResponse.json({ success: true, message: "Rates updated." })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Update failed" }, { status: 400 })
  }
}
