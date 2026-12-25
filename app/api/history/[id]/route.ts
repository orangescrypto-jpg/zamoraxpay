// app/api/history/[id]/route.ts
// RETENTION FEATURE — transaction detail. One owner-scoped endpoint that
// returns a single order (with its gift message and delivered data) plus
// the wallet ledger rows tied to that order, so /history/[id] can render
// a full permalink-able receipt in one request.
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const { id } = await params

  // Owner-scoped: a foreign id is indistinguishable from a missing one.
  const orderResult = await d1Query("SELECT * FROM vtu_orders_all WHERE id = ? AND user_id = ? LIMIT 1", [id, auth.uid])
  const order = orderResult.results?.[0]
  if (!order) {
    return NextResponse.json({ error: "Transaction not found" }, { status: 404 })
  }

  const walletRows = await d1Query(
    "SELECT id, type, direction, amount_kobo, balance_after_kobo, reference, status, created_at FROM wallet_transactions WHERE related_order_id = ? AND user_id = ? ORDER BY created_at ASC",
    [id, auth.uid],
  )

  return NextResponse.json({
    order,
    walletTransactions: walletRows.results ?? [],
  })
}
