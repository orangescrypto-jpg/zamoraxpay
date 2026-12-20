// app/api/esim/countries/route.ts
// Cached country grid for the Buy eSIM page (flags via image_url).
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { listCountries } from "@/src/services/esimService"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  try {
    const countries = await listCountries()
    return NextResponse.json({ countries })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load eSIM countries" }, { status: 502 })
  }
}
