// app/api/admin/wallet-transfers/route.ts
// Staff listing of wallet transfers with search (id, phone, user id) and
// status filter. Reversal itself lives in [id]/reverse and is admin-only.
import { NextRequest, NextResponse } from "next/server"
import { requireStaff } from "@/lib/auth-server"
import { d1Query } from "@/lib/db"

export async function GET(req: NextRequest) {
  const auth = await requireStaff(req)
  if (!auth.ok) return auth.error

  try {
    const search = req.nextUrl.searchParams.get("search")?.trim()
    const status = req.nextUrl.searchParams.get("status")
    const limit = Math.min(200, Math.max(1, Number(req.nextUrl.searchParams.get("limit") ?? "100") || 100))
    const offset = Math.max(0, Number(req.nextUrl.searchParams.get("offset") ?? "0") || 0)

    const where: string[] = []
    const params: unknown[] = []
    if (search) {
      where.push("(t.id = ? OR t.sender_phone LIKE ? OR t.recipient_phone LIKE ? OR t.sender_user_id = ? OR t.recipient_user_id = ?)")
      params.push(search, `%${search}%`, `%${search}%`, search, search)
    }
    if (status === "completed" || status === "reversed") {
      where.push("t.status = ?")
      params.push(status)
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : ""

    const rows = (
      await d1Query(
        `SELECT t.*, su.full_name AS sender_name, ru.full_name AS recipient_name
           FROM wallet_transfers t
           LEFT JOIN users su ON su.id = t.sender_user_id
           LEFT JOIN users ru ON ru.id = t.recipient_user_id
           ${whereSql}
          ORDER BY t.created_at DESC LIMIT ? OFFSET ?`,
        [...params, limit + 1, offset],
      )
    ).results ?? []
    return NextResponse.json({ transfers: rows.slice(0, limit), hasMore: rows.length > limit })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load transfers" }, { status: 500 })
  }
}
