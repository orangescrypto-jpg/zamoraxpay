// app/api/esim/quote/route.ts
// LIVE re-quote for one package (provider price + the admin markup). The buy
// dialog shows this number before the PIN; the buy route re-quotes AGAIN at
// purchase time, so a stale quote can never be charged.
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { quotePackagePrice } from "@/src/services/esimService"
import { getSettingNumber } from "@/src/services/siteSettings"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const packageId = req.nextUrl.searchParams.get("packageId")
  if (!packageId) return NextResponse.json({ error: "packageId is required" }, { status: 400 })

  try {
    const quote = await quotePackagePrice(packageId)
    const markupPct = await getSettingNumber("esim_markup_pct", 5)
    const chargedKobo = Math.round(quote.priceKobo * (1 + markupPct / 100))
    return NextResponse.json({
      packageName: quote.packageName,
      packageType: quote.packageType,
      providerPriceKobo: quote.priceKobo,
      markupPct,
      chargedKobo,
    })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not fetch a live price" }, { status: 502 })
  }
}
