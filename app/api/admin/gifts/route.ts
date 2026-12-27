// app/api/admin/gifts/route.ts
// Staff view of gift codes: search by code, creator, redeemer or number;
// filters by type and status; headline totals including the money currently
// held in unredeemed gifts. Moderator-and-up can VIEW; money actions
// (cancel+refund, extend) live in the [id] routes and require admin.
import { NextRequest, NextResponse } from "next/server"
import { requireStaff } from "@/lib/auth-server"
import { adminSearchGifts, adminGiftTotals } from "@/src/services/gifts"

export async function GET(req: NextRequest) {
  const auth = await requireStaff(req)
  if (!auth.ok) return auth.error

  try {
    const url = req.nextUrl.searchParams
    const [searchResult, totals] = await Promise.all([
      adminSearchGifts({
        search: url.get("search"),
        type: url.get("type"),
        status: url.get("status"),
        batchId: url.get("batchId"),
        limit: Number(url.get("limit") ?? "100") || 100,
        offset: Number(url.get("offset") ?? "0") || 0,
      }),
      url.get("withTotals") === "1" ? adminGiftTotals() : Promise.resolve(null),
    ])
    return NextResponse.json({ gifts: searchResult.gifts, hasMore: searchResult.hasMore, totals })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load gifts" }, { status: 500 })
  }
}
