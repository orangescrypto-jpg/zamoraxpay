// app/api/admin/pricing/route.ts
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { listPricingRules, upsertPricingRule, deletePricingRule } from "@/src/services/pricing"
import { d1Query } from "@/lib/d1"
import type { VtuServiceType } from "@/src/types"

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  const serviceType = req.nextUrl.searchParams.get("serviceType") as VtuServiceType | null
  const rules = await listPricingRules(serviceType ?? undefined)

  // Billers/pricing rows the syncs discovered (from provider_plan_mappings
  // and pricing_rules) beyond the page's hardcoded lists - e.g. betting
  // billers mySubwallet's sync found ("Bet9ja", "MSport", ...) or cable
  // billers like Showmax. The admin pricing page merges these into its
  // Network / Biller dropdown so every synced biller is selectable.
  const [mappingBillers, ruleBillers] = await Promise.all([
    d1Query(
      "SELECT DISTINCT service_type, network_or_biller FROM provider_plan_mappings WHERE is_active = 1",
      [],
    ),
    d1Query("SELECT DISTINCT service_type, network_or_biller FROM pricing_rules", []),
  ])
  const discovered: Record<string, string[]> = {}
  for (const row of [...(mappingBillers.results ?? []), ...(ruleBillers.results ?? [])] as any[]) {
    if (!row.service_type || !row.network_or_biller) continue
    const list = discovered[row.service_type] ?? (discovered[row.service_type] = [])
    if (!list.includes(row.network_or_biller)) list.push(row.network_or_biller)
  }

  return NextResponse.json({ rules, discoveredBillers: discovered })
}

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const body = await req.json()
    const { id, serviceType, networkOrBiller, planCode, retailPriceKobo, wholesalePriceKobo, convenienceFeeKobo } = body

    if (!serviceType || !networkOrBiller || retailPriceKobo == null || wholesalePriceKobo == null) {
      return NextResponse.json(
        { error: "serviceType, networkOrBiller, retailPriceKobo, and wholesalePriceKobo are required" },
        { status: 400 },
      )
    }

    await upsertPricingRule(
      {
        id,
        serviceType,
        networkOrBiller,
        planCode: planCode ?? null,
        retailPriceKobo,
        wholesalePriceKobo,
        convenienceFeeKobo: convenienceFeeKobo ?? 0,
      },
      auth.uid,
    )

    return NextResponse.json({ success: true })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Update failed" }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    // Bulk delete: POST-style body with an array of ids. Falls back to
    // the original single-id query-param delete when no body is sent.
    const contentLength = req.headers.get("content-length")
    if (contentLength && contentLength !== "0") {
      const body = await req.json().catch(() => null)
      if (body?.ids && Array.isArray(body.ids) && body.ids.length > 0) {
        for (const id of body.ids) {
          await deletePricingRule(id)
        }
        return NextResponse.json({ success: true, deletedCount: body.ids.length })
      }
    }

    const id = req.nextUrl.searchParams.get("id")
    if (!id) {
      return NextResponse.json({ error: "id is required" }, { status: 400 })
    }

    await deletePricingRule(id)
    return NextResponse.json({ success: true })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Delete failed" }, { status: 500 })
  }
}
