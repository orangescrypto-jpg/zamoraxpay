// app/api/gifts/config/route.ts
// Public create-form configuration: which gift types are enabled, airtime
// min/max, expiry days. Logged-in accounts only.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { getGiftConfig } from "@/src/services/gifts"

export async function GET(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error
  try {
    const config = await getGiftConfig()
    return NextResponse.json(config)
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load gift settings" }, { status: 500 })
  }
}
