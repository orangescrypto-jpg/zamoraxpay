// app/api/airtime-to-cash/route.ts
// The "Airtime to Cash" page reads its on/off state, discount rate, contact
// info, and (new) whether the on-platform API flow is active from here.
//
// TWO MODES:
//   - apiMode = false (default): the off-platform info page. The exchange
//     happens directly with the admin-set contact; nothing touches wallets.
//   - apiMode = true: mySubwallet is enabled for airtime_to_cash, so the
//     page renders the guided API flow (OTP -> convert, or the Glo link
//     flow) and wallets are credited automatically at the admin-set rate.
//
// Requires no auth for the config read since the page itself needs to
// render the same way for any logged-in user - same posture as before.

import { NextResponse } from "next/server"
import { d1Query } from "@/lib/d1"
import { getActiveVtuProviders } from "@/src/services/config"
import { isFeatureEnabled } from "@/src/services/config"

// Renders per request: reads D1 at runtime, not at build time.
export const dynamic = "force-dynamic"

export async function GET() {
  const [flagResult, settingsResult, a2cFlag, activeProviders] = await Promise.all([
    d1Query("SELECT is_enabled FROM feature_flags WHERE key = 'airtime_to_cash'", []),
    d1Query(
      `SELECT key, value FROM site_settings
       WHERE key IN ('airtime_to_cash_discount_percent', 'airtime_to_cash_contact_phone', 'airtime_to_cash_contact_email')`,
      [],
    ),
    isFeatureEnabled("service_airtime_to_cash"),
    getActiveVtuProviders("airtime_to_cash"),
  ])

  // Same default-to-enabled posture as isFeatureEnabled() in
  // src/services/config.ts: a flag row that hasn't been seeded yet
  // should never silently hide a feature nobody explicitly turned off.
  const flagRow = flagResult.results?.[0]
  const enabled = flagRow ? flagRow.is_enabled === 1 : true

  const rows = settingsResult.results ?? []
  const discountPercent = Number(
    rows.find((r: any) => r.key === "airtime_to_cash_discount_percent")?.value ?? "80",
  )
  const contactPhone = rows.find((r: any) => r.key === "airtime_to_cash_contact_phone")?.value ?? ""
  const contactEmail = rows.find((r: any) => r.key === "airtime_to_cash_contact_email")?.value ?? ""

  // API mode: a provider is enabled for airtime_to_cash AND the new service
  // flag is on. mysubwallet is the only adapter wired today.
  const apiMode = a2cFlag && activeProviders.some((p) => p.providerKey === "mysubwallet")

  return NextResponse.json({
    enabled,
    apiMode,
    discountPercent: Number.isFinite(discountPercent) ? discountPercent : 80,
    contactPhone,
    contactEmail,
  })
}
