// app/api/cron/sync-mysubwallet-catalog/route.ts
// Daily catalog refresh for the mySubwallet integration. Point any
// scheduler at this URL once a day (Vercel Cron / Cloudflare Cron Trigger,
// same as /api/cron/reconcile-pending-orders) with the standard cron
// Bearer secret. It:
//   1. Re-syncs the mySubwallet plan mappings (data, cable, exam_pin) and
//      the four credential maps, then reconciles pricing - so wholesale
//      cost changes flow through to customer prices without an admin
//      remembering to press Sync.
//   2. Refreshes the eSIM country list and the global package catalog so
//      the Buy eSIM page reads a fresh cache.
//   3. Reconciles eSIM orders stuck provisioning or awaiting review.
//   4. Checks the provider wallet balance and alerts through the admin
//      notification mechanism when it drops below the threshold (Phase 9).
// Every step is individually guarded: one failing step never stops the rest.

import { NextRequest, NextResponse } from "next/server"
import { verifyCronAuth } from "@/src/services/cronAuth"
import { syncMySubwalletPlans } from "@/src/services/providerPlanSync"
import { syncEsimCountries, syncEsimGlobalPackages, reconcileEsims } from "@/src/services/esimService"
import { getVtuProviderCredentials } from "@/src/services/config"
import { reconcilePricingFromMappings } from "@/src/services/pricingReconcile"
import { d1Query } from "@/lib/d1"
import { fetchProviderBalance } from "@/src/services/providers/vtu/mysubwallet"
import { getSettingNumber, getSetting } from "@/src/services/siteSettings"

export async function GET(req: NextRequest) {
  const authError = await verifyCronAuth(req)
  if (authError) return authError

  const summary: Record<string, unknown> = {}

  // 1 + 2. Plan + credential sync, then pricing reconcile.
  try {
    const credentials = await getVtuProviderCredentials("mysubwallet")
    const sync = await syncMySubwalletPlans("cron", credentials)
    summary.plans = sync
  } catch (err) {
    summary.plansError = err instanceof Error ? err.message : "Plan sync failed"
  }

  try {
    await reconcilePricingFromMappings("data", "cron")
    await reconcilePricingFromMappings("cable", "cron")
    await reconcilePricingFromMappings("exam_pin", "cron")
    summary.pricingReconciled = true
  } catch (err) {
    summary.pricingError = err instanceof Error ? err.message : "Pricing reconcile failed"
  }

  try {
    summary.esimCountries = await syncEsimCountries()
    summary.esimGlobalPackages = await syncEsimGlobalPackages()
  } catch (err) {
    summary.esimCatalogError = err instanceof Error ? err.message : "eSIM catalog sync failed"
  }

  // 3. Provisioning / needs_review reconciliation.
  try {
    summary.esimReconcile = await reconcileEsims()
  } catch (err) {
    summary.esimReconcileError = err instanceof Error ? err.message : "eSIM reconcile failed"
  }

  // 4. Provider balance + low-balance alert. Alerts once per low reading
  // (a marker setting stops the daily cron from repeating the alert until
  // the balance has recovered above the threshold).
  try {
    const credentials = await getVtuProviderCredentials("mysubwallet")
    const balance = await fetchProviderBalance(credentials)
    const threshold = await getSettingNumber("mysubwallet_low_balance_threshold_kobo", 5_000_000)
    const balanceKobo = Math.round(balance.balance * 100)
    summary.balance = balance
    const alreadyAlerted = (await getSetting("mysubwallet_low_balance_notified_at")) ?? ""
    const lowAndNotAlerted = threshold > 0 && balanceKobo < threshold && !alreadyAlerted
    const recovered = threshold > 0 && balanceKobo >= threshold && alreadyAlerted
    if (lowAndNotAlerted) {
      await alertLowBalance(balanceKobo, threshold)
      await d1Query(
        `INSERT INTO site_settings (key, label, description, value, value_type, updated_at)
         VALUES ('mysubwallet_low_balance_notified_at', 'mySubwallet: Last Low Balance Alert', 'Internal marker: when the last low-balance alert fired, so the daily check does not repeat it every run', datetime('now'), 'text')
         ON CONFLICT(key) DO UPDATE SET value = datetime('now'), updated_at = datetime('now')`,
      )
      summary.lowBalanceAlerted = true
    } else if (recovered) {
      await d1Query(
        `UPDATE site_settings SET value = '', updated_at = datetime('now') WHERE key = 'mysubwallet_low_balance_notified_at'`,
      )
      summary.lowBalanceRecovered = true
    }
  } catch (err) {
    // A 401/402 from the balance read is itself a provider health signal -
    // surface it in the summary; the providers page health card reads the
    // same credentials on demand.
    summary.balanceError = err instanceof Error ? err.message : "Balance check failed"
  }

  return NextResponse.json({ success: true, summary })
}

// Admin notification path: writes an admin_audit_log row (the same mechanism
// the fraud/retention alerts use) and logs loudly, so the admin dashboard's
// audit feed picks it up without a new notification subsystem.
async function alertLowBalance(balanceKobo: number, thresholdKobo: number): Promise<void> {
  const message = `mySubwallet provider balance is low: NGN ${(balanceKobo / 100).toLocaleString()} (threshold NGN ${(thresholdKobo / 100).toLocaleString()}). Top up the provider wallet to avoid failed purchases.`
  console.error("[sync-mysubwallet-catalog]", message)
  await d1Query(
    `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, before_json, after_json)
     VALUES (?, 'system', 'mysubwallet.low_balance_alert', 'vtu_provider_configs', 'mysubwallet', NULL, ?)`,
    [crypto.randomUUID(), JSON.stringify({ message, balanceKobo, thresholdKobo })],
  ).catch((err) => console.error("[sync-mysubwallet-catalog] audit insert failed:", err))
}
