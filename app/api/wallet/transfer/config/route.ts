// app/api/wallet/transfer/config/route.ts
// Public transfer configuration for the send-money page: min, max, daily
// limit, flat fee and the new-account cooldown. Logged-in accounts only;
// these are the same flat limits the server enforces at submit time.
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { getSettingNumber } from "@/src/services/siteSettings"
import { isFeatureEnabled } from "@/src/services/config"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error
  try {
    const [enabled, minKobo, maxKobo, dailyLimitKobo, feeKobo, cooldownHours] = await Promise.all([
      isFeatureEnabled("wallet_transfers"),
      getSettingNumber("transfer_min_amount_kobo", 10000),
      getSettingNumber("transfer_max_amount_kobo", 5000000),
      getSettingNumber("transfer_daily_limit_kobo", 10000000),
      getSettingNumber("transfer_fee_kobo", 0),
      getSettingNumber("transfer_new_account_cooldown_hours", 72),
    ])
    return NextResponse.json({ enabled, minKobo, maxKobo, dailyLimitKobo, feeKobo, cooldownHours })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load transfer settings" }, { status: 500 })
  }
}
