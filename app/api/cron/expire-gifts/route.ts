// app/api/cron/expire-gifts/route.ts
// Auto-refunds every active gift past its expiry (ZPGIFTREF-<giftId>,
// UNIQUE, replay-safe) and recovers gifts stranded in 'redeeming' by a
// mid-fulfillment crash. Follows the existing cronAuth pattern.
// Vercel: add to vercel.json  { "crons": [{ "path": "/api/cron/expire-gifts", "schedule": "0 * * * *" }] }
// Cloudflare: add a Cron Trigger in wrangler.jsonc that fetches this URL hourly.
// Any other host: point any scheduler at this URL once an hour.
import { NextRequest, NextResponse } from "next/server"
import { verifyCronAuth } from "@/src/services/cronAuth"
import { runGiftExpiry } from "@/src/services/gifts"

export async function GET(req: NextRequest) {
  const authError = await verifyCronAuth(req)
  if (authError) return authError
  try {
    const result = await runGiftExpiry()
    return NextResponse.json({ ok: true, ...result })
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : "Gift expiry failed" }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  return GET(req)
}
