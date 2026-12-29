// app/api/cron/check-provider-balances/route.ts
// Low-balance alerts for every VTU provider that holds a prepaid wallet
// (ClubKonnect, mySubwallet, Inlomax, Pairgate). Point any scheduler at this
// URL (hourly is sensible) with the standard cron Bearer secret.
//
// Per ENABLED provider it reads the live wallet balance and compares it with
// <providerKey>_low_balance_threshold_kobo (0 = alerts off). It alerts once
// per low reading: a <providerKey>_low_balance_notified_at marker stops
// repeat alerts until the balance recovers above the threshold. mySubwallet
// shares its marker and audit action with the daily catalog cron, so the two
// never double-alert. One provider failing never stops the others.

import { NextRequest, NextResponse } from "next/server"
import { verifyCronAuth } from "@/src/services/cronAuth"
import { getVtuProviderCredentials } from "@/src/services/config"
import { d1Query } from "@/lib/d1"
import { getSetting, getSettingNumber } from "@/src/services/siteSettings"
import {
  BALANCE_PROVIDER_KEYS,
  defaultLowBalanceThresholdKobo,
  fetchVtuProviderBalance,
  lowBalanceMarkerKey,
  lowBalanceThresholdKey,
} from "@/src/services/providers/vtu/providerBalance"

export async function GET(req: NextRequest) {
  const authError = await verifyCronAuth(req)
  if (authError) return authError

  const enabledRows = await d1Query("SELECT provider_key FROM vtu_provider_configs WHERE is_enabled = 1")
  const enabled = new Set((enabledRows.results ?? []).map((r: any) => String(r.provider_key)))

  const summary: Record<string, unknown> = {}

  for (const providerKey of BALANCE_PROVIDER_KEYS) {
    if (!enabled.has(providerKey)) {
      summary[providerKey] = { skipped: "disabled" }
      continue
    }
    try {
      const credentials = await getVtuProviderCredentials(providerKey)
      const { balanceKobo } = await fetchVtuProviderBalance(providerKey, credentials)
      const threshold = await getSettingNumber(
        lowBalanceThresholdKey(providerKey),
        defaultLowBalanceThresholdKobo(providerKey),
      )
      const markerKey = lowBalanceMarkerKey(providerKey)
      const alreadyAlerted = (await getSetting(markerKey)) ?? ""
      const entry: Record<string, unknown> = { balanceKobo, thresholdKobo: threshold }

      if (threshold > 0 && balanceKobo < threshold && !alreadyAlerted) {
        await alertLowBalance(providerKey, balanceKobo, threshold)
        await d1Query(
          `INSERT INTO site_settings (key, label, description, value, value_type, updated_at)
           VALUES (?, ?, 'Internal marker: when the last low-balance alert fired, so the check does not repeat it every run', datetime('now'), 'text', datetime('now'))
           ON CONFLICT(key) DO UPDATE SET value = datetime('now'), updated_at = datetime('now')`,
          [markerKey, `${providerKey}: Last Low Balance Alert`],
        )
        entry.alerted = true
      } else if (threshold > 0 && balanceKobo >= threshold && alreadyAlerted) {
        await d1Query(
          `UPDATE site_settings SET value = '', updated_at = datetime('now') WHERE key = ?`,
          [markerKey],
        )
        entry.recovered = true
      }
      summary[providerKey] = entry
    } catch (err) {
      summary[providerKey] = { error: err instanceof Error ? err.message : "Balance check failed" }
    }
  }

  return NextResponse.json({ success: true, summary })
}

// Same admin notification path as the mySubwallet alert: an admin_audit_log
// row plus a loud log line.
async function alertLowBalance(providerKey: string, balanceKobo: number, thresholdKobo: number): Promise<void> {
  const message = `${providerKey} provider balance is low: NGN ${(balanceKobo / 100).toLocaleString()} (threshold NGN ${(thresholdKobo / 100).toLocaleString()}). Top up the provider wallet to avoid failed purchases.`
  console.error("[check-provider-balances]", message)
  await d1Query(
    `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, before_json, after_json)
     VALUES (?, 'system', ?, 'vtu_provider_configs', ?, NULL, ?)`,
    [crypto.randomUUID(), `${providerKey}.low_balance_alert`, providerKey, JSON.stringify({ message, balanceKobo, thresholdKobo })],
  ).catch((err) => console.error("[check-provider-balances] audit insert failed:", err))
}
