// app/api/admin/ambassadors/toggle/route.ts
// Approved <-> suspended toggle for an ambassador. Suspension is the
// abuse/fraud hold: a suspended ambassador earns nothing new and cannot
// request payouts. Approve/reject of PENDING applications lives on the
// parent route, not here.

import { NextRequest, NextResponse } from "next/server"
import { randomUUID } from "crypto"
import { requireAdmin } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"
import { toggleAmbassador } from "@/src/services/ambassador"

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const { ambassadorId, enabled } = await req.json()
    if (!ambassadorId || typeof enabled !== "boolean") {
      return NextResponse.json({ error: "ambassadorId and enabled (boolean) are required" }, { status: 400 })
    }

    const result = await toggleAmbassador(ambassadorId, enabled)
    if (!result.success) return NextResponse.json({ error: result.message }, { status: 400 })

    try {
      await d1Query(
        `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, before_json, after_json)
         VALUES (?, ?, 'ambassador.toggle', 'ambassadors', ?, NULL, ?)`,
        [randomUUID(), auth.uid, ambassadorId, JSON.stringify({ enabled })],
      )
    } catch (err) {
      console.error("[admin/ambassadors/toggle] audit log write failed:", err)
    }

    return NextResponse.json({ success: true, message: result.message })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Toggle failed" }, { status: 400 })
  }
}
