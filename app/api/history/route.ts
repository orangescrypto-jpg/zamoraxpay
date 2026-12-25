// app/api/history/route.ts
// Paginated transaction history feed (orders + wallet activity).
//
// Previously this returned a hard-capped "newest 50 of each" with no
// pagination, which meant older transactions were permanently
// unreachable from the UI. Pages are now served with ?page=&pageSize=.
// hasMore detection fetches pageSize+1 rows per source and slices, so
// pagination costs no extra COUNT query (D1 request budget).
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { getOrderHistory, getWalletTransactionHistory } from "@/src/services/vtuOrders"

const MAX_PAGE_SIZE = 50
const DEFAULT_PAGE_SIZE = 25

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const rawPage = Number(req.nextUrl.searchParams.get("page") ?? "1")
  const rawSize = Number(req.nextUrl.searchParams.get("pageSize") ?? String(DEFAULT_PAGE_SIZE))
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1
  const pageSize = Number.isFinite(rawSize) && rawSize >= 1 ? Math.min(Math.floor(rawSize), MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE
  const offset = (page - 1) * pageSize

  // One row past the page size is the hasMore probe - never returned.
  const [ordersPage, walletPage] = await Promise.all([
    getOrderHistory(auth.uid, pageSize + 1, undefined, offset),
    getWalletTransactionHistory(auth.uid, pageSize + 1, undefined, offset),
  ])

  const ordersHasMore = ordersPage.length > pageSize
  const walletHasMore = walletPage.length > pageSize

  return NextResponse.json({
    page,
    pageSize,
    orders: ordersPage.slice(0, pageSize),
    walletTransactions: walletPage.slice(0, pageSize),
    ordersHasMore,
    walletHasMore,
  })
}
