// app/api/admin/provider-plan-mappings/sync-clubkonnect-epin/route.ts
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { syncClubkonnectEpinPrices } from "@/src/services/providerPlanSync"
import { getVtuProviderCredentials } from "@/src/services/config"
import { reconcilePricingFromMappings } from "@/src/services/pricingReconcile"

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    // epinDiscountPercent / epinDiscountPercentByNetwork are set on the
    // Providers admin page (stored in ClubKonnect's own
    // credentials_json, alongside userId/baseUrl) — see the discount
    // note above syncClubkonnectEpinPrices.
    const credentials = await getVtuProviderCredentials("clubkonnect")
    const result = await syncClubkonnectEpinPrices(auth.uid, credentials)
    await reconcilePricingFromMappings("epin", auth.uid)
    return NextResponse.json({ success: true, ...result })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Sync failed" },
      { status: 500 },
    )
  }
}
