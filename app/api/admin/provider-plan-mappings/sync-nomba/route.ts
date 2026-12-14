// app/api/admin/provider-plan-mappings/sync-nomba/route.ts
// Pulls Nomba's live data-bundle and cable-TV catalogs and upserts
// provider_plan_mappings rows with provider_key = 'nomba' - the same
// pattern as the sync-pairgate-data / sync-vtugate / sync-clubkonnect
// routes. These rows are what let the cost-based router consider Nomba
// when picking the cheapest provider per plan (see the
// provider_plan_mappings comment in schema.sql); without a sync, Nomba
// can never be selected for data/cable even when enabled and cheapest.
//
// Requires the nomba VTU provider's credentials (accountId, clientId,
// clientSecret) to be saved in the Admin Panel first. Electricity and
// betting are deliberately not synced: Nomba has no plan catalog for
// them (see src/services/providerPlanSync.ts, Nomba section).

import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { syncNombaDataPlans, syncNombaCablePlans } from "@/src/services/providerPlanSync"
import { getVtuProviderCredentials } from "@/src/services/config"
import { reconcilePricingFromMappings } from "@/src/services/pricingReconcile"

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const credentials = await getVtuProviderCredentials("nomba")
    const dataResult = await syncNombaDataPlans(auth.uid, credentials)
    const cableResult = await syncNombaCablePlans(auth.uid, credentials)
    await reconcilePricingFromMappings("data", auth.uid)
    await reconcilePricingFromMappings("cable", auth.uid)
    // Both service types synced in one click, so the response flattens
    // data+cable into ONE PlanSyncResult-shaped summary — the admin
    // page's generic sync card (syncProvider("nomba")) reads
    // fetched/created/updated/skipped/deleted off the top level and
    // wouldn't see them nested under data/cable. The per-service
    // breakdown stays available under the data/cable keys.
    return NextResponse.json({
      success: true,
      fetched: dataResult.fetched + cableResult.fetched,
      created: dataResult.created + cableResult.created,
      updated: dataResult.updated + cableResult.updated,
      skipped: dataResult.skipped + cableResult.skipped,
      deleted: dataResult.deleted + cableResult.deleted,
      data: dataResult,
      cable: cableResult,
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Sync failed" },
      { status: 500 },
    )
  }
}
