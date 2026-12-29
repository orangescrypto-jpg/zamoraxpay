// src/services/providers/vtu/providerBalance.ts
// One entry point for reading a VTU provider's own wallet balance, used by
// the admin balance card and the low-balance alert cron.
//
// Endpoints per provider:
//   mysubwallet  GET /api/balance                      (verified, see mysubwallet.ts)
//   clubkonnect  GET /APIWalletBalanceV1.asp?UserID&APIKey
//   inlomax      GET /balance          Authorization: Token <key>
//   pairgate     GET /balance          Authorization: Bearer <key>
//
// The clubkonnect, inlomax and pairgate paths were NOT in the repo's
// verified docs notes. If one of them is wrong the admin card shows the
// provider's error text, and the path can be overridden without a deploy by
// saving credentials.balancePath for that provider (e.g. "/wallet/balance").
// The response parser accepts the common field names (balance, funds,
// available_balance, wallet_balance) at the top level or under `data`.

import { fetchWithRetry } from "@/lib/fetch-with-retry"
import { fetchProviderBalance as fetchMySubwalletBalance } from "@/src/services/providers/vtu/mysubwallet"
import { readJsonOrThrow } from "@/src/services/providers/vtu/safeJson"
import type { VtuProviderCredentials } from "@/src/services/providers/vtu/types"

export const BALANCE_PROVIDER_KEYS = ["clubkonnect", "mysubwallet", "inlomax", "pairgate"] as const
export type BalanceProviderKey = (typeof BALANCE_PROVIDER_KEYS)[number]

export function isBalanceProvider(key: string): key is BalanceProviderKey {
  return (BALANCE_PROVIDER_KEYS as readonly string[]).includes(key)
}

export function lowBalanceThresholdKey(providerKey: string): string {
  return `${providerKey}_low_balance_threshold_kobo`
}

export function lowBalanceMarkerKey(providerKey: string): string {
  return `${providerKey}_low_balance_notified_at`
}

// mySubwallet keeps its original NGN 50,000 default; the others default to
// NGN 10,000. 0 turns alerts off for that provider.
export function defaultLowBalanceThresholdKobo(providerKey: string): number {
  return providerKey === "mysubwallet" ? 5_000_000 : 1_000_000
}

export interface ProviderBalanceResult {
  providerKey: BalanceProviderKey
  balanceNaira: number
  balanceKobo: number
  currency: string
  bonusBalance?: number
  airtimeToCashBalance?: number
}

function toNumber(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null
  if (typeof raw !== "string") return null
  const cleaned = raw.replace(/[₦,\s]|NGN/gi, "")
  if (!cleaned) return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

const BALANCE_FIELDS = ["balance", "funds", "available_balance", "availableBalance", "wallet_balance", "walletBalance"]

function extractBalance(json: any): number | null {
  for (const holder of [json?.data, json]) {
    if (!holder || typeof holder !== "object") continue
    for (const field of BALANCE_FIELDS) {
      const n = toNumber(holder[field])
      if (n !== null) return n
    }
  }
  return null
}

function ensureNotErrorEnvelope(json: any, label: string): void {
  const status = String(json?.status ?? "").toLowerCase()
  if (status === "error" || status === "failed" || json?.status === false) {
    throw new Error(String(json?.message ?? json?.msg ?? `${label} balance request was rejected`))
  }
}

async function clubkonnectBalance(credentials: VtuProviderCredentials): Promise<number> {
  const baseUrl = credentials.baseUrl || process.env.CLUBKONNECT_BASE_URL || "https://www.nellobytesystems.com"
  const userId = credentials.userId || process.env.CLUBKONNECT_USERID
  const apiKey = credentials.apiKey || process.env.CLUBKONNECT_APIKEY
  if (!userId || !apiKey) throw new Error("ClubKonnect UserID/APIKey not configured")
  const path = credentials.balancePath || "/APIWalletBalanceV1.asp"
  const url = new URL(`${baseUrl}${path}`)
  url.searchParams.set("UserID", userId)
  url.searchParams.set("APIKey", apiKey)
  const res = await fetchWithRetry(url.toString(), { method: "GET" }, { retries: 2, timeoutMs: 15_000, retryUnsafe: false })
  const json = await readJsonOrThrow(res, "ClubKonnect balance")
  const balance = extractBalance(json)
  if (balance === null) {
    throw new Error(String(json?.status ?? json?.message ?? "ClubKonnect did not return a balance"))
  }
  return balance
}

async function inlomaxBalance(credentials: VtuProviderCredentials): Promise<number> {
  const testMode = credentials.testMode === "true" || credentials.testMode === "1"
  const baseUrl =
    credentials.baseUrl ||
    process.env.INLOMAX_BASE_URL ||
    (testMode ? "https://inlomax.com/sandbox" : "https://inlomax.com/api")
  const apiKey = credentials.apiKey || process.env.INLOMAX_API_KEY
  if (!apiKey) throw new Error("Inlomax API key not configured")
  const path = credentials.balancePath || "/balance"
  const res = await fetchWithRetry(
    `${baseUrl}${path}`,
    { method: "GET", headers: { Authorization: `Token ${apiKey}` } },
    { retries: 2, timeoutMs: 15_000 },
  )
  const json = await readJsonOrThrow(res, "Inlomax balance")
  ensureNotErrorEnvelope(json, "Inlomax")
  const balance = extractBalance(json)
  if (balance === null) throw new Error("Inlomax did not return a balance")
  return balance
}

async function pairgateBalance(credentials: VtuProviderCredentials): Promise<number> {
  const baseUrl = credentials.baseUrl || process.env.PAIRGATE_BASE_URL || "https://pairgate.com/api/v1"
  const apiKey = credentials.apiKey || process.env.PAIRGATE_API_KEY
  if (!apiKey) throw new Error("Pairgate API key not configured")
  // Pairgate's balance path isn't in our verified notes, so try the common
  // ones in order unless balancePath pins it. Read-only GETs, safe to probe.
  const paths = credentials.balancePath ? [credentials.balancePath] : ["/balance", "/wallet/balance", "/account/balance"]
  let lastError = "Pairgate did not return a balance"
  for (const path of paths) {
    try {
      const res = await fetchWithRetry(
        `${baseUrl}${path}`,
        { method: "GET", headers: { Authorization: `Bearer ${apiKey}` } },
        { retries: 1, timeoutMs: 15_000 },
      )
      const json = await readJsonOrThrow(res, "Pairgate balance")
      ensureNotErrorEnvelope(json, "Pairgate")
      const balance = extractBalance(json)
      if (balance !== null) return balance
    } catch (err) {
      lastError = err instanceof Error ? err.message : lastError
    }
  }
  throw new Error(`${lastError} (set balancePath in the provider credentials if Pairgate uses a different path)`)
}

export async function fetchVtuProviderBalance(
  providerKey: BalanceProviderKey,
  credentials: VtuProviderCredentials,
): Promise<ProviderBalanceResult> {
  if (providerKey === "mysubwallet") {
    const b = await fetchMySubwalletBalance(credentials)
    return {
      providerKey,
      balanceNaira: b.balance,
      balanceKobo: Math.round(b.balance * 100),
      currency: b.currency,
      bonusBalance: b.bonusBalance,
      airtimeToCashBalance: b.airtimeToCashBalance,
    }
  }
  const naira =
    providerKey === "clubkonnect"
      ? await clubkonnectBalance(credentials)
      : providerKey === "inlomax"
        ? await inlomaxBalance(credentials)
        : await pairgateBalance(credentials)
  return { providerKey, balanceNaira: naira, balanceKobo: Math.round(naira * 100), currency: "NGN" }
}
