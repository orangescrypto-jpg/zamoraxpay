// app/api/admin/providers/vtu/balance/route.ts
// Admin provider balance card (Phase 9): reads the mySubwallet wallet via
// GET /api/balance and returns the balance plus the provider's stored health
// status, so the card reflects 401 (bad token) and insufficient-balance
// errors through the same last_health_status field the health checks use.
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { getVtuProviderCredentials, isFeatureEnabled } from "@/src/services/config"
import { fetchProviderBalance } from "@/src/services/providers/vtu/mysubwallet"
import { getSettingNumber } from "@/src/services/siteSettings"
import { d1Query } from "@/lib/d1"

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  const providerKey = req.nextUrl.searchParams.get("providerKey") ?? "mysubwallet"
  if (providerKey !== "mysubwallet") {
    return NextResponse.json({ error: "Balance is only available for mysubwallet today" }, { status: 400 })
  }

  const configResult = await d1Query(
    "SELECT last_health_status, last_health_check_at, is_enabled FROM vtu_provider_configs WHERE provider_key = ?",
    [providerKey],
  )
  const configRow = (configResult.results ?? [])[0] as any

  try {
    const credentials = await getVtuProviderCredentials(providerKey)
    const balance = await fetchProviderBalance(credentials)
    const thresholdKobo = await getSettingNumber("mysubwallet_low_balance_threshold_kobo", 5_000_000)
    const balanceKobo = Math.round(balance.balance * 100)
    return NextResponse.json({
      providerKey,
      balance,
      balanceKobo,
      thresholdKobo,
      lowBalance: thresholdKobo > 0 && balanceKobo < thresholdKobo,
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
