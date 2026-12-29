// app/api/admin/providers/vtu/balance/route.ts
// Admin provider balance card: reads a provider's own wallet balance
// (mySubwallet, ClubKonnect, Inlomax, Pairgate) and returns it with the
// low-balance threshold and the provider's stored health status.
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { getVtuProviderCredentials } from "@/src/services/config"
import {
  fetchVtuProviderBalance,
  isBalanceProvider,
  lowBalanceThresholdKey,
  defaultLowBalanceThresholdKobo,
} from "@/src/services/providers/vtu/providerBalance"
import { getSettingNumber } from "@/src/services/siteSettings"
import { d1Query } from "@/lib/d1"

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  const providerKey = req.nextUrl.searchParams.get("providerKey") ?? "mysubwallet"
  if (!isBalanceProvider(providerKey)) {
    return NextResponse.json({ error: `Balance is not available for ${providerKey}` }, { status: 400 })
  }

  const configResult = await d1Query(
    "SELECT last_health_status, last_health_check_at, is_enabled FROM vtu_provider_configs WHERE provider_key = ?",
    [providerKey],
  )
  const configRow = (configResult.results ?? [])[0] as any

  try {
    const credentials = await getVtuProviderCredentials(providerKey)
    const result = await fetchVtuProviderBalance(providerKey, credentials)
    const thresholdKobo = await getSettingNumber(
      lowBalanceThresholdKey(providerKey),
      defaultLowBalanceThresholdKobo(providerKey),
    )
    return NextResponse.json({
      providerKey,
      balance: {
        balance: result.balanceNaira,
        bonusBalance: result.bonusBalance ?? 0,
        airtimeToCashBalance: result.airtimeToCashBalance ?? 0,
        currency: result.currency,
      },
      balanceKobo: result.balanceKobo,
      thresholdKobo,
      lowBalance: thresholdKobo > 0 && result.balanceKobo < thresholdKobo,
      lastHealthStatus: configRow?.last_health_status ?? null,
      isEnabled: configRow?.is_enabled === 1,
    })
  } catch (err) {
    return NextResponse.json(
      {
        providerKey,
        error: err instanceof Error ? err.message : "Could not read the provider balance",
        lastHealthStatus: configRow?.last_health_status ?? null,
        isEnabled: configRow?.is_enabled === 1,
      },
      { status: 502 },
    )
  }
}
