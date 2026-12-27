// app/api/gifts/cancel/route.ts
// The creator cancels one active gift; the wallet is refunded in full with
// the UNIQUE ZPGIFTREF-<giftId> reference (see cancelGiftByCreator). A
// cancel racing the expiry cron can only ever pay out once.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { cancelGiftByCreator } from "@/src/services/gifts"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error
  try {
    const body = await req.json()
    const giftId = String(body?.giftId ?? "")
    if (!giftId) return NextResponse.json({ error: "giftId is required" }, { status: 400 })
    const result = await cancelGiftByCreator(giftId, auth.uid)
    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not cancel the gift" }, { status: 500 })
  }
}
