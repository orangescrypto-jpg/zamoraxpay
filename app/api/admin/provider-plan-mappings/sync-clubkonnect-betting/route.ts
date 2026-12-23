// app/api/admin/provider-plan-mappings/sync-clubkonnect-betting/route.ts
// app/api/admin/provider-plan-mappings/sync-clubkonnect-betting/route.ts
// Pulls ClubKonnect's live betting company catalog (APIBettingTypeV2.asp,
// UserID-only — no APIKey needed) and stores the display-name ->
// BettingCompany-code map the betting adapter resolves purchases against
// (credentials.clubkonnectBettingCodes on the clubkonnect provider row).
//
// Deliberately NO reconcilePricingFromMappings call, unlike the data/cable/
// exam-pin sync routes: betting is a flexible-amount service with no
// planCode, so this sync writes no provider_plan_mappings rows and there is
// nothing for reconcile to price — see syncClubkonnectBetting in
// providerPlanSync.ts.
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { syncClubkonnectBetting } from "@/src/services/providerPlanSync"
import { getVtuProviderCredentials } from "@/src/services/config"

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const credentials = await getVtuProviderCredentials("clubkonnect")
    const result = await syncClubkonnectBetting(auth.uid, credentials)
    return NextResponse.json({ success: true, ...result })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Sync failed" },
      { status: 500 },
    )
  }
}
