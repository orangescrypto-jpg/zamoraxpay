// app/api/admin/gifts/[id]/cancel/route.ts
// Money action: cancel an active gift and refund its creator. requireAdmin
// (moderators view gifts but do not move money). Every action lands in
// admin_audit_log (see adminCancelGift).
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { adminCancelGift } from "@/src/services/gifts"

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error
  const { id } = await params
  try {
    const result = await adminCancelGift(id, auth.uid)
    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not cancel the gift" }, { status: 500 })
  }
}
