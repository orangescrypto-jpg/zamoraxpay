// app/api/admin/provider-plan-mappings/sync-mysubwallet/route.ts
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { syncMySubwalletPlans } from "@/src/services/providerPlanSync"
import { syncEsimCountries, syncEsimGlobalPackages } from "@/src/services/esimService"
import { getVtuProviderCredentials } from "@/src/services/config"
import { reconcilePricingFromMappings } from "@/src/services/pricingReconcile"

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const credentials = await getVtuProviderCredentials("mysubwallet")
    // syncMySubwalletPlans also writes the credential maps the purchase
    // adapter needs (cableProviderIds, discoIds, bettingBillerIds,
    // airtimeNetworkIds) as a side effect - see providerPlanSync.ts.
    const result = await syncMySubwalletPlans(auth.uid, credentials)

    // eSIM catalog: countries + the global package list are cheap and make
    // the Buy eSIM page work immediately; per-country package lists sync on
    // demand the first time a customer opens that country (see esimService).
    let esimCountries = 0
    let esimGlobalPackages = 0
    let esimError: string | undefined
    try {
      esimCountries = await syncEsimCountries()
      esimGlobalPackages = await syncEsimGlobalPackages()
    } catch (err) {
      // The VTU plan sync above already succeeded - an eSIM catalog problem
      // (no esim service enabled, provider down) must not fail the request.
      esimError = err instanceof Error ? err.message : "eSIM catalog sync failed"
    }

    await reconcilePricingFromMappings("data", auth.uid)
    await reconcilePricingFromMappings("cable", auth.uid)
    await reconcilePricingFromMappings("exam_pin", auth.uid)

    return NextResponse.json({ success: true, ...result, esimCountries, esimGlobalPackages, esimError })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Sync failed" },
      { status: 500 },
    )
  }
}
