// app/api/admin/provider-plan-mappings/sync-vtung-epin/route.ts
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { syncVtungEpinPrices } from "@/src/services/providerPlanSync"
import { getVtuProviderCredentials } from "@/src/services/config"
import { reconcilePricingFromMappings } from "@/src/services/pricingReconcile"

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    // epinDiscountPercent / epinDiscountPercentByNetwork live in
    // VTU.ng's own credentials_json, independent of ClubKonnect's —
    // see the note above syncVtungEpinPrices.
    const credentials = await getVtuProviderCredentials("vtung")
    const result = await syncVtungEpinPrices(auth.uid, credentials)
    await reconcilePricingFromMappings("epin", auth.uid)
    return NextResponse.json({ success: true, ...result })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Sync failed" },
      { status: 500 },
    )
  }
}
