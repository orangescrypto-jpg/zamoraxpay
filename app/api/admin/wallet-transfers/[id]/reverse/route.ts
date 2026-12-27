// app/api/admin/wallet-transfers/[id]/reverse/route.ts
// Admin-only reversal of a completed wallet transfer: debits the recipient
// the net they received, credits the sender back the original amount (fee
// not refunded), and flips the audit row to 'reversed'. This is the ONLY
// path by which transferred money is ever reversed. Money-moving admin
// action -> requireAdmin (not requireStaff), same split as
// admin/withdrawals/[id]/approve.
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { reverseTransfer } from "@/src/services/walletTransfer"
import { randomUUID } from "crypto"
import { d1Query } from "@/lib/d1"

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error
  const { id } = await params
  try {
    const body = await req.json().catch(() => ({}))
    const reason = String(body?.reason ?? "").slice(0, 300)
    if (!reason.trim()) {
      return NextResponse.json({ error: "A reason is required for every reversal" }, { status: 400 })
    }
    const result = await reverseTransfer(id, auth.uid, reason)
    if (result.success) {
      await d1Query(
        `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, after_json)
         VALUES (?, ?, 'wallet_transfer.reverse', 'wallet_transfers', ?, ?)`,
        [randomUUID(), auth.uid, id, JSON.stringify({ reason })],
      ).catch(() => {})
    }
    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Reversal failed" }, { status: 500 })
  }
}
