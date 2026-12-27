// app/api/gifts/list/route.ts
// The creator's own gifts ("My Gifts" tabs) and their own batches.
// Logged-in accounts only; codes are NOT returned here - they are revealed
// one at a time via /api/gifts/reveal so the decrypted code never rides a
// bulk listing response.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { listMyGifts, listMyBatches } from "@/src/services/gifts"

export async function GET(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const status = req.nextUrl.searchParams.get("status")
    const page = Math.max(1, Number(req.nextUrl.searchParams.get("page") ?? "1") || 1)
    const pageSize = Math.min(50, Math.max(5, Number(req.nextUrl.searchParams.get("pageSize") ?? "25") || 25))
    const result = await listMyGifts(auth.uid, status, pageSize, (page - 1) * pageSize)
    const batches = req.nextUrl.searchParams.get("withBatches") === "1" ? await listMyBatches(auth.uid) : undefined
    return NextResponse.json({
      gifts: result.gifts,
      hasMore: result.hasMore,
      page,
      batches,
    })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load your gifts" }, { status: 500 })
  }
}
