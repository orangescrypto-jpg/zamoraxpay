// app/api/esim/packages/route.ts
// Package cards for one country (or the Global tab). Reads the cache with a
// daily TTL and refreshes that slice on demand; prices here are DISPLAY
// ONLY - /api/esim/quote re-quotes live before buy.
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { listPackages } from "@/src/services/esimService"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const countryParam = req.nextUrl.searchParams.get("country")
  const typeParam = req.nextUrl.searchParams.get("type")
  const packageType = typeParam === "DATA-VOICE-SMS" ? "DATA-VOICE-SMS" : typeParam === "DATA-ONLY" ? "DATA-ONLY" : undefined

  if (!countryParam) {
    return NextResponse.json({ error: "country is required (a numeric id, or \"global\")" }, { status: 400 })
  }

  try {
    const country = countryParam === "global" ? "global" : Number(countryParam)
    if (country !== "global" && !Number.isFinite(country)) {
      return NextResponse.json({ error: "country must be a numeric id or \"global\"" }, { status: 400 })
    }
    const packages = await listPackages(country, packageType)
    return NextResponse.json({ packages })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load eSIM packages" }, { status: 502 })
  }
}
