// app/api/admin/gifts/[id]/extend/route.ts
// Money-adjacent action: extend (or revive) a gift's expiry window.
// requireAdmin; audited in adminExtendGiftExpiry.
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { adminExtendGiftExpiry } from "@/src/services/gifts"

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error
  const { id } = await params
  try {
    const body = await req.json().catch(() => ({}))
    const days = Number(body?.days)
    if (!Number.isFinite(days)) {
      return NextResponse.json({ error: "days is required" }, { status: 400 })
    }
    const result = await adminExtendGiftExpiry(id, auth.uid, days)
    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not extend the expiry" }, { status: 500 })
  }
}
