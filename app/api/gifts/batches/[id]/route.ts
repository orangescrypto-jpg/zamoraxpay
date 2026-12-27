// app/api/gifts/batches/[id]/route.ts
// One of the creator's own batches with every code, status and decrypted
// code (CSV export and "copy all" read this).
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { getMyBatch } from "@/src/services/gifts"

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error
  const { id } = await params
  try {
    const result = await getMyBatch(auth.uid, id)
    if (!result) return NextResponse.json({ error: "Batch not found" }, { status: 404 })
    return NextResponse.json(result)
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load the batch" }, { status: 500 })
  }
}
