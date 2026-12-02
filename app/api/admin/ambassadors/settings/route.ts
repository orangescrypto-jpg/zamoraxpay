// app/api/admin/ambassadors/settings/route.ts
// Platform defaults panel (mirrors the settings-editor pattern from
// /admin/pricing-policies): default commission %, default flat bonus
// (kobo), and the commission window in days. Writes go through
// updateSetting so the audit trail on site_settings stays intact, and
// one admin_audit_log row records the whole panel save.

import { NextRequest, NextResponse } from "next/server"
import { randomUUID } from "crypto"
import { requireAdmin } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"
import { updateSetting } from "@/src/services/siteSettings"

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const { commissionPct, flatBonusKobo, windowDays } = await req.json()

    if (!Number.isFinite(commissionPct) || commissionPct < 0 || commissionPct > 100) {
      return NextResponse.json({ error: "Commission % must be between 0 and 100" }, { status: 400 })
    }
    if (!Number.isInteger(flatBonusKobo) || flatBonusKobo < 0) {
      return NextResponse.json({ error: "Flat bonus must be a non-negative whole number of kobo" }, { status: 400 })
    }
    if (!Number.isInteger(windowDays) || windowDays < 0) {
      return NextResponse.json({ error: "Commission window must be a non-negative whole number of days" }, { status: 400 })
    }

    await Promise.all([
      updateSetting("ambassador_commission_pct", String(commissionPct), auth.uid),
      updateSetting("ambassador_flat_bonus_kobo", String(flatBonusKobo), auth.uid),
      updateSetting("ambassador_commission_window_days", String(windowDays), auth.uid),
    ])

    try {
      await d1Query(
        `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, before_json, after_json)
         VALUES (?, ?, 'ambassador.defaults', 'site_settings', 'ambassador_program', NULL, ?)`,
        [randomUUID(), auth.uid, JSON.stringify({ commissionPct, flatBonusKobo, windowDays })],
      )
    } catch (err) {
      console.error("[admin/ambassadors/settings] audit log write failed:", err)
    }

    return NextResponse.json({ success: true, message: "Ambassador defaults saved." })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Save failed" }, { status: 400 })
  }
}
