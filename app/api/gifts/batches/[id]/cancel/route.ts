// app/api/gifts/batches/[id]/cancel/route.ts
// Cancels every still-open code in the creator's batch in one tap; each
// code refunds individually with its own UNIQUE ZPGIFTREF-<giftId>, so a
// partially-failed sweep never loses money.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { cancelMyBatch } from "@/src/services/gifts"

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error
  const { id } = await params
  try {
    const result = await cancelMyBatch(auth.uid, id)
    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not cancel the batch" }, { status: 500 })
  }
}
