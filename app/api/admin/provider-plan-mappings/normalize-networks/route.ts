// app/api/admin/provider-plan-mappings/normalize-networks/route.ts
// ONE-SHOT REPAIR for the "only MTN shows plans" data bug.
//
// Root cause (fixed in providerPlanSync.ts): several provider syncs
// wrote provider_plan_mappings under the provider's own network
// spelling — "GLO", "AIRTEL", "9MOBILE" (VTUGate uppercases,
// ClubKonnect keys uppercase, Nomba cable "GOTV") — while the buy
// pages request the canonical labels ("Glo", "Airtel", "9mobile",
// "GOtv"). Only "MTN" happened to already be canonical, so MTN plans
// (and prices) showed and every other network read as "No data plans
// are configured". The sync-side fix stops NEW mislabeled rows, but
// rows ALREADY in the live D1 stay mislabeled until this repair runs:
//
//   1. provider_plan_mappings rows whose network_or_biller canonicalizes
//      to a different label are re-labeled to the canonical one. If the
//      canonical twin already exists for the same
//      (service_type, plan_code, provider_key) — UNIQUE constraint —
//      the mislabeled duplicate is deleted instead of updated.
//   2. pricing_rules rows under the mislabeled labels follow the same
//      twin-check re-label (no UNIQUE constraint here, so the twin
//      check is done in JS: keep the canonical row, drop the
//      mislabeled shadow). Manual (auto_priced = 0) rows are re-labeled
//      with their prices intact — never dropped unless a canonical twin
//      already exists.
//   3. reconcilePricingFromMappings runs for every affected service
//      type so auto-priced rules re-align with the now-correctly-labeled
//      mappings (the removal pass deletes any mislabeled auto-priced
//      rules left behind).
//
// Safe to run repeatedly: after one pass there are no mislabeled
// labels left, so a second run finds nothing to do.
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { d1Query, d1Batch } from "@/lib/d1"
import { canonicalNetworkLabel } from "@/src/services/providerPlanSync"
import { reconcilePricingFromMappings } from "@/src/services/pricingReconcile"
import type { VtuServiceType } from "@/src/types"

// Service types reconcilePricingFromMappings supports (needs a seeded
// pricing_policies row — all five are seeded by migrations).
const RECONCILABLE_SERVICES = new Set<VtuServiceType>(["data", "cable", "electricity", "exam_pin", "betting"])

interface ServiceNetworkRow {
  service_type: string
  network_or_biller: string
}

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    // 1. Which (service_type, mislabeled label) pairs exist at all?
    const distinctResult = await d1Query(
      `SELECT DISTINCT service_type, network_or_biller FROM provider_plan_mappings`,
    )
    const relabels: { serviceType: VtuServiceType; from: string; to: string }[] = []
    for (const row of (distinctResult.results ?? []) as unknown as ServiceNetworkRow[]) {
      if (!row?.network_or_biller) continue
      const to = canonicalNetworkLabel(row.network_or_biller)
      if (to && to !== row.network_or_biller) {
        relabels.push({
          serviceType: row.service_type as VtuServiceType,
          from: row.network_or_biller,
          to,
        })
      }
    }

    let mappingsRelabeled = 0
    let mappingsDuplicatesDeleted = 0
    let rulesRelabeled = 0
    let rulesDuplicatesDeleted = 0

    for (const relabel of relabels) {
      // 2a. Mappings: fetch the mislabeled rows AND the natural keys
      // already taken under the canonical label, decide UPDATE vs
      // DELETE per row in JS, write in one batch.
      const [fromRows, toKeys] = await Promise.all([
        d1Query(
          `SELECT id, plan_code, provider_key FROM provider_plan_mappings
           WHERE service_type = ? AND network_or_biller = ?`,
          [relabel.serviceType, relabel.from],
        ),
        d1Query(
          `SELECT plan_code, provider_key FROM provider_plan_mappings
           WHERE service_type = ? AND network_or_biller = ?`,
          [relabel.serviceType, relabel.to],
        ),
      ])
      const takenKeys = new Set(
        (toKeys.results ?? []).map((r: any) => `${r.plan_code}\u0000${r.provider_key}`),
      )
      const mappingWrites: { sql: string; params: unknown[] }[] = []
      for (const row of (fromRows.results ?? []) as any[]) {
        if (takenKeys.has(`${row.plan_code}\u0000${row.provider_key}`)) {
          // Canonical twin exists — the UNIQUE constraint would reject
          // the re-label, so drop the mislabeled duplicate instead.
          mappingsDuplicatesDeleted++
          mappingWrites.push({ sql: `DELETE FROM provider_plan_mappings WHERE id = ?`, params: [row.id] })
        } else {
          mappingsRelabeled++
          takenKeys.add(`${row.plan_code}\u0000${row.provider_key}`)
          mappingWrites.push({
            sql: `UPDATE provider_plan_mappings SET network_or_biller = ? WHERE id = ?`,
            params: [relabel.to, row.id],
          })
        }
      }
      await d1Batch(mappingWrites)

      // 2b. pricing_rules under the same mislabeled label — same
      // twin-check, keeping whichever row already sits on the
      // canonical label.
      const [rulesFrom, rulesTo] = await Promise.all([
        d1Query(
          `SELECT id, plan_code FROM pricing_rules
           WHERE service_type = ? AND network_or_biller = ?`,
          [relabel.serviceType, relabel.from],
        ),
        d1Query(
          `SELECT plan_code FROM pricing_rules
           WHERE service_type = ? AND network_or_biller = ? AND plan_code IS NOT NULL`,
          [relabel.serviceType, relabel.to],
        ),
      ])
      const takenRuleKeys = new Set(
        (rulesTo.results ?? []).map((r: any) => r.plan_code as string),
      )
      const ruleWrites: { sql: string; params: unknown[] }[] = []
      for (const row of (rulesFrom.results ?? []) as any[]) {
        // NULL plan_code rows are flat/flexible prices — they can only
        // have one twin per (service_type, network); treat them the
        // same way via a sentinel key.
        const key = row.plan_code == null ? "\u0000null" : (row.plan_code as string)
        if (takenRuleKeys.has(key)) {
          rulesDuplicatesDeleted++
          ruleWrites.push({ sql: `DELETE FROM pricing_rules WHERE id = ?`, params: [row.id] })
        } else {
          rulesRelabeled++
          takenRuleKeys.add(key)
          ruleWrites.push({
            sql: `UPDATE pricing_rules SET network_or_biller = ? WHERE id = ?`,
            params: [relabel.to, row.id],
          })
        }
      }
      await d1Batch(ruleWrites)
    }

    // 3. Re-align auto-priced pricing_rules with the corrected mappings
    // for every service type this repair touched.
    const reconcileResults: Record<string, unknown> = {}
    const touched = Array.from(new Set(relabels.map((r) => r.serviceType)))
    for (const serviceType of touched) {
      if (!RECONCILABLE_SERVICES.has(serviceType)) continue
      try {
        reconcileResults[serviceType] = await reconcilePricingFromMappings(serviceType, auth.uid)
      } catch (err) {
        reconcileResults[serviceType] = {
          error: err instanceof Error ? err.message : "Reconcile failed",
        }
      }
    }

    return NextResponse.json({
      success: true,
      relabels,
      mappingsRelabeled,
      mappingsDuplicatesDeleted,
      rulesRelabeled,
      rulesDuplicatesDeleted,
      reconcileResults,
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Normalize failed" },
      { status: 500 },
    )
  }
}
