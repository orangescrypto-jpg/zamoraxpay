// app/api/admin/expire-gifts/route.ts
// Admin "Run now" for the gift expiry sweep: refunds expired gifts (shared
// codes get only their unused slots back) and recovers stuck redemptions.
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { runGiftExpiry } from "@/src/services/gifts"

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error
  try {
    const result = await runGiftExpiry()
    return NextResponse.json({ ok: true, ...result })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Gift expiry failed" }, { status: 500 })
  }
}
