// app/api/admin/transactions/route.ts
// Reconciliation view: VTU orders and wallet transactions in one place
// so staff can spot a webhook that silently failed to credit, or an
// order stuck in "pending". Open to any staff role — this is a
// read-only view useful for support/moderation, not just admins.
//
// WALLET LEDGER TAB FIXES (this tab used to "not work well"):
//   - filter by ledger TYPE (before: only status was filterable)
//   - search by user (phone or user id) — the missing piece that made
//     finding a specific customer's ledger rows near impossible
//   - real pagination instead of a hardcoded limit of 100
import { NextRequest, NextResponse } from "next/server"
import { requireStaff } from "@/lib/auth-server"
import { d1Query } from "@/lib/db"
import { withDisplayAmount } from "@/src/services/vtuOrders"

const MAX_LIMIT = 200

export async function GET(req: NextRequest) {
  const auth = await requireStaff(req)
  if (!auth.ok) return auth.error

  try {
    const type = req.nextUrl.searchParams.get("type") ?? "orders" // 'orders' | 'wallet'
    const status = req.nextUrl.searchParams.get("status")
    const txType = req.nextUrl.searchParams.get("txType") // wallet ledger type filter
    const search = req.nextUrl.searchParams.get("search")?.trim()
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(req.nextUrl.searchParams.get("limit") ?? "50") || 50))
    const offset = Math.max(0, Number(req.nextUrl.searchParams.get("offset") ?? "0") || 0)

    if (type === "wallet") {
      const where: string[] = []
      const params: unknown[] = []
      if (status) {
        where.push("wt.status = ?")
        params.push(status)
      }
      if (txType) {
        where.push("wt.type = ?")
        params.push(txType)
      }
      if (search) {
        // Search by user phone or user id. Phone matching uses the same
        // digits-only normalization everywhere else in the app — but ONLY
        // when the search actually contains digits: with a text-only search
        // the LIKE pattern would be '%%', which matches EVERY user's phone
        // and silently returned the whole ledger as if the filter was
        // ignored (this is why searching e.g. a name looked broken).
        const digits = search.replace(/\D/g, "")
        if (digits) {
          where.push("(wt.user_id = ? OR EXISTS (SELECT 1 FROM users u WHERE u.id = wt.user_id AND u.phone LIKE ?))")
          params.push(search, `%${digits}%`)
        } else {
          where.push("wt.user_id = ?")
          params.push(search)
        }
      }
      const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : ""

      const result = await d1Query(
        `SELECT wt.*, u.phone AS user_phone, u.full_name AS user_name
           FROM wallet_transactions wt
           LEFT JOIN users u ON u.id = wt.user_id
           ${whereSql}
          ORDER BY wt.created_at DESC LIMIT ? OFFSET ?`,
        [...params, limit + 1, offset],
      )
      const rows = result.results ?? []
      return NextResponse.json({ transactions: rows.slice(0, limit), hasMore: rows.length > limit, offset })
    }

    // VTU orders: same new search + pagination contract. Search covers the
    // recipient, the order id and the owning user's phone/id.
    const where: string[] = []
    const params: unknown[] = []
    if (status) {
      where.push("o.status = ?")
      params.push(status)
    }
    if (search) {
      // Same digits-only rule as the wallet branch: a text-only search must
      // not turn the phone match into LIKE '%%' (matches every user).
      const digits = search.replace(/\D/g, "")
      if (digits) {
        where.push("(o.id = ? OR o.recipient LIKE ? OR o.user_id = ? OR EXISTS (SELECT 1 FROM users u WHERE u.id = o.user_id AND u.phone LIKE ?))")
        params.push(search, `%${search}%`, search, `%${digits}%`)
      } else {
        where.push("(o.id = ? OR o.recipient LIKE ? OR o.user_id = ?)")
        params.push(search, `%${search}%`, search)
      }
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : ""

    const result = await d1Query(
      `SELECT o.*, u.phone AS user_phone, u.full_name AS user_name
         FROM vtu_orders o
         LEFT JOIN users u ON u.id = o.user_id
         ${whereSql}
        ORDER BY o.created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit + 1, offset],
    )
    const rows = (result.results ?? []).map(withDisplayAmount)
    return NextResponse.json({ orders: rows.slice(0, limit), hasMore: rows.length > limit, offset })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load transactions" }, { status: 500 })
  }
}
