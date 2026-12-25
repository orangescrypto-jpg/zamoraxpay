// src/services/esimService.ts
// Service abstraction layer - eSIM bundles (mySubwallet /api/esim/*).
//
// Deliberately NOT routed through vtuRouter.ts / runPurchaseFlow.ts, same
// reasoning as internationalTopupService.ts: the product is a country or
// global package (not a network_or_biller/plan_code pair priced via
// pricing_rules), the purchase is priced LIVE at buy time (provider price
// x a site-settings markup, never the cached catalog price), and the flow
// has its own lifecycle: buy -> possibly provisioning (plan_status 0) ->
// QR/install link ready -> optional top-ups.
//
// PROVIDER-NEUTRAL SHAPE, ONE PROVIDER TODAY: which provider handles a
// purchase is resolved via getActiveVtuProviders("esim") - the same
// admin-controlled priority mechanism every other service uses. Only
// mysubwallet is seeded with "esim" in supports_services today.
//
// SAFETY CONTRACT (critical, see the buy flow below):
//   mySubwallet's /api/esim/buy and /api/esim/topup have NO request-id
//   field - they are NOT idempotent. Every call charges the wallet. So:
//   - The provider is called EXACTLY ONCE per attempt. fetchWithRetry is
//     used with retries: 0 (its own retry loop would re-send the buy).
//   - On a CLEAR fail response (parseable JSON, status "fail"): refund.
//   - On timeout / unknown / unparseable: the order goes to needs_review,
//     NO refund and NO re-buy. The reconcile cron matches against
//     GET /api/esim/my (newest first, by package name + time window) to
//     find whether the buy actually landed.
//   - Wallet is debited BEFORE the provider call (same debit-then-buy order
//     as every other purchase path), so an unknown outcome leaves the debit
//     standing until a human/reconcile resolves it - never a free eSIM.

import { randomUUID } from "crypto"
import { d1Batch, d1Query } from "@/lib/d1"
import { isFeatureEnabled, getActiveVtuProviders, getVtuProviderCredentials } from "@/src/services/config"
import { getSettingNumber } from "@/src/services/siteSettings"
import { resolveMySubwalletConfig } from "@/src/services/providers/vtu/mysubwallet"
import { checkPinWithLimit } from "@/src/services/pinGuard"
import { debitWallet, refundWallet } from "@/src/services/wallet"
import { runAfterResponse } from "@/lib/afterResponse"
import { sendPurchaseReceiptEmail } from "@/src/services/email"
import type { VtuProviderCredentials } from "@/src/services/providers/vtu/types"

export interface EsimCountry {
  id: number
  name: string
  countryCode: string
  imageUrl: string | null
}

export interface EsimPackage {
  id: string
  name: string
  dataQuantity: number
  dataUnit: string
  validity: number
  validityUnit: string
  priceNgn: number
  packageType: "DATA-ONLY" | "DATA-VOICE-SMS"
  isGlobal: boolean
}

const CATALOG_TTL_MINUTES = 60 * 24 // cached catalog is refreshed daily by the cron; pages read it, they never wait on the provider

async function resolveProvider(nativeDB?: any): Promise<{ providerKey: string; credentials: VtuProviderCredentials } | null> {
  const active = await getActiveVtuProviders("esim", nativeDB)
  for (const providerConfig of active) {
    if (providerConfig.providerKey !== "mysubwallet") continue // only adapter wired today
    const credentials = await getVtuProviderCredentials(providerConfig.providerKey, nativeDB)
    return { providerKey: providerConfig.providerKey, credentials }
  }
  return null
}

function applyMarkup(providerPriceKobo: number, markupPct: number): number {
  return Math.round(providerPriceKobo * (1 + markupPct / 100))
}

async function mySubwalletGet(credentials: VtuProviderCredentials, path: string): Promise<any> {
  const config = resolveMySubwalletConfig(credentials)
  if (!config) throw new Error("mySubwallet API key not configured")
  const res = await fetch(`${config.baseUrl}${path}`, {
    method: "GET",
    headers: { "Content-Type": "application/json", Authorization: `Token ${config.apiKey}` },
    // Deliberate plain fetch + AbortController, NOT fetchWithRetry: every
    // eSIM endpoint below is either a read (safe to retry at the HTTP layer
    // anyway) or, for the buy/topup helpers that reuse this helper, a
    // NON-idempotent POST that must never be re-sent automatically.
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let json: any
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`mySubwallet eSIM returned a non-JSON response (HTTP ${res.status})`)
  }
  return json
}

// Single POST with NO automatic retry. Returns { ok, json?, errorMessage? }:
//   ok=true            -> parseable JSON response (any status)
//   ok=false           -> network/timeout/unparseable; the caller decides
//                         refund vs needs_review (NEVER a silent re-send).
async function mySubwalletPostOnce(
  credentials: VtuProviderCredentials,
  path: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; json?: any; errorMessage?: string }> {
  const config = resolveMySubwalletConfig(credentials)
  if (!config) return { ok: false, errorMessage: "mySubwallet API key not configured" }
  try {
    const res = await fetch(`${config.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Token ${config.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000), // provisioning can be slow; still bounded
    })
    const text = await res.text()
    let json: any
    try {
      json = text ? JSON.parse(text) : {}
    } catch {
      return { ok: false, errorMessage: `mySubwallet returned a non-JSON response (HTTP ${res.status})` }
    }
    return { ok: true, json }
  } catch (err) {
    return { ok: false, errorMessage: err instanceof Error ? err.message : "mySubwallet request failed" }
  }
}

// ── Catalog (cache-first) ────────────────────────────────────────────

export async function listCountries(nativeDB?: any): Promise<EsimCountry[]> {
  const cached = await d1Query(
    `SELECT id, country_id, country_name, country_code, image_url, last_synced_at
       FROM esim_catalog_cache WHERE kind = 'country' ORDER BY country_name ASC`,
    [],
    nativeDB,
  )
  const rows = (cached.results ?? []) as any[]
  const freshest = rows.reduce<string | null>((acc, r) => (r.last_synced_at > (acc ?? "") ? r.last_synced_at : acc), null)
  const fresh = freshest ? Date.now() - Date.parse(String(freshest).replace(" ", "T") + "Z") < CATALOG_TTL_MINUTES * 60_000 : false

  if (rows.length > 0 && fresh) {
    return rows.map((r) => ({
      id: Number(r.country_id),
      name: String(r.country_name),
      countryCode: String(r.country_code ?? ""),
      imageUrl: r.image_url ? String(r.image_url) : null,
    }))
  }

  // Cache empty or stale: try a live refresh, then read back (fall back to
  // whatever is cached if the provider is unreachable).
  try {
    await syncEsimCountries(nativeDB)
    const refreshed = await d1Query(
      `SELECT id, country_id, country_name, country_code, image_url
         FROM esim_catalog_cache WHERE kind = 'country' ORDER BY country_name ASC`,
      [],
      nativeDB,
    )
    return ((refreshed.results ?? []) as any[]).map((r) => ({
      id: Number(r.country_id),
      name: String(r.country_name),
      countryCode: String(r.country_code ?? ""),
      imageUrl: r.image_url ? String(r.image_url) : null,
    }))
  } catch {
    if (rows.length > 0) {
      return rows.map((r) => ({
        id: Number(r.country_id),
        name: String(r.country_name),
        countryCode: String(r.country_code ?? ""),
        imageUrl: r.image_url ? String(r.image_url) : null,
      }))
    }
    throw new Error("eSIM countries are not available right now")
  }
}

export async function listPackages(
  countryId: number | "global",
  packageType: "DATA-ONLY" | "DATA-VOICE-SMS" | undefined,
  nativeDB?: any,
): Promise<EsimPackage[]> {
  const isGlobal = countryId === "global"
  const countryKey = isGlobal ? null : String(countryId)
  const cached = await d1Query(
    `SELECT * FROM esim_catalog_cache
      WHERE kind = 'package' AND is_global = ? AND ${isGlobal ? "country_id IS NULL" : "country_id = ?"}
      ORDER BY price_ngn ASC`,
    isGlobal ? [1] : [0, countryKey],
    nativeDB,
  )
  const rows = (cached.results ?? []) as any[]
  const freshest = rows.reduce<string | null>((acc, r) => (r.last_synced_at > (acc ?? "") ? r.last_synced_at : acc), null)
  const fresh = freshest ? Date.now() - Date.parse(String(freshest).replace(" ", "T") + "Z") < CATALOG_TTL_MINUTES * 60_000 : false

  if (rows.length === 0 || !fresh) {
    // Refresh this slice (one country, or global) on demand. Failures fall
    // back to the cache; a completely empty cache throws.
    try {
      if (isGlobal) await syncEsimGlobalPackages(nativeDB)
      else await syncEsimCountryPackages(Number(countryId), nativeDB)
      const refreshed = await d1Query(
        `SELECT * FROM esim_catalog_cache
          WHERE kind = 'package' AND is_global = ? AND ${isGlobal ? "country_id IS NULL" : "country_id = ?"}
          ORDER BY price_ngn ASC`,
        isGlobal ? [1] : [0, countryKey],
        nativeDB,
      )
      return mapPackageRows((refreshed.results ?? []) as any[], isGlobal)
    } catch {
      if (rows.length === 0) throw new Error("eSIM packages are not available right now")
    }
  }

  return mapPackageRows(rows, isGlobal)
    .filter((p) => (packageType ? p.packageType === packageType : true))
}

function mapPackageRows(rows: any[], isGlobal: boolean): EsimPackage[] {
  return rows.map((r) => ({
    id: String(r.package_id ?? ""),
    name: String(r.name ?? ""),
    dataQuantity: Number(r.data_quantity ?? 0),
    dataUnit: String(r.data_unit ?? "GB"),
    validity: Number(r.package_validity ?? 0),
    validityUnit: String(r.package_validity_unit ?? "Day"),
    priceNgn: Number(r.price_ngn ?? 0),
    packageType: r.package_type === "DATA-VOICE-SMS" ? "DATA-VOICE-SMS" : "DATA-ONLY",
    isGlobal,
  }))
}

// Live re-quote of one package right before buy. NEVER trust the cache for
// the amount charged - this is the only legitimate price at buy time.
export async function quotePackagePrice(
  packageId: string,
  nativeDB?: any,
): Promise<{ priceKobo: number; packageName: string; packageType: "DATA-ONLY" | "DATA-VOICE-SMS" }> {
  const resolved = await resolveProvider(nativeDB)
  if (!resolved) throw new Error("eSIM purchases are not available right now")
  const json = await mySubwalletGet(resolved.credentials, `/api/esim/catalog/package/${encodeURIComponent(packageId)}`)
  if (String(json?.status ?? "").toLowerCase() !== "success" || !json?.data) {
    throw new Error(json?.message ?? "This eSIM package is no longer available")
  }
  const priceNgn = Number(json.data.price_ngn)
  if (!Number.isFinite(priceNgn) || priceNgn <= 0) throw new Error("This eSIM package has no valid price right now")
  return {
    priceKobo: Math.round(priceNgn * 100),
    packageName: String(json.data.name ?? packageId),
    packageType: json.data.package_type === "DATA-VOICE-SMS" ? "DATA-VOICE-SMS" : "DATA-ONLY",
  }
}

// ── Sync (cron + admin button) ───────────────────────────────────────

// PERF (D1 invocations): this used to run one d1Query PER catalog row -
// a full sync is hundreds of rows, i.e. hundreds of subrequests from a
// single Worker invocation (they count against the per-invocation cap
// and each pays its own REST round-trip off-Workers). d1Batch squashes
// them into ONE native batch() per 50 statements.
async function upsertCacheRows(rows: Record<string, unknown>[], nativeDB?: any): Promise<void> {
  await d1Batch(
    rows.map((row) => ({
      sql: `INSERT INTO esim_catalog_cache
        (id, kind, country_id, country_code, country_name, image_url, package_id, name,
         data_quantity, data_unit, package_validity, package_validity_unit, price_ngn, package_type, is_global, last_synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind, country_id = excluded.country_id, country_code = excluded.country_code,
         country_name = excluded.country_name, image_url = excluded.image_url, package_id = excluded.package_id,
         name = excluded.name, data_quantity = excluded.data_quantity, data_unit = excluded.data_unit,
         package_validity = excluded.package_validity, package_validity_unit = excluded.package_validity_unit,
         price_ngn = excluded.price_ngn, package_type = excluded.package_type, is_global = excluded.is_global,
         last_synced_at = datetime('now')`,
      params: [
        row.id, row.kind, row.country_id ?? null, row.country_code ?? null, row.country_name ?? null,
        row.image_url ?? null, row.package_id ?? null, row.name ?? null, row.data_quantity ?? null,
        row.data_unit ?? null, row.package_validity ?? null, row.package_validity_unit ?? null,
        row.price_ngn ?? null, row.package_type ?? null, row.is_global ?? 0,
      ],
    })),
    nativeDB,
  )
}

export interface EsimCatalogSyncResult {
  countries: number
  globalPackages: number
  error?: string
}

// Countries only - cheap, one call. Packages are synced separately (the
// global list) or on demand (per country) because walking every country's
// paginated catalog is hundreds of calls.
export async function syncEsimCountries(nativeDB?: any): Promise<number> {
  const resolved = await resolveProvider(nativeDB)
  if (!resolved) throw new Error("No enabled provider supports eSIM")
  const json = await mySubwalletGet(resolved.credentials, "/api/esim/catalog/countries")
  if (String(json?.status ?? "").toLowerCase() !== "success" || !Array.isArray(json?.data)) {
    throw new Error(json?.message ?? "mySubwallet eSIM countries returned a failing status")
  }
  const rows = (json.data as any[]).map((c) => ({
    id: `country:${c.id}`,
    kind: "country",
    country_id: String(c.id),
    country_code: c.country_code ?? null,
    country_name: c.name ?? null,
    image_url: c.image_url ?? null,
    is_global: 0,
  }))
  await upsertCacheRows(rows, nativeDB)
  return rows.length
}

export async function syncEsimGlobalPackages(nativeDB?: any): Promise<number> {
  const resolved = await resolveProvider(nativeDB)
  if (!resolved) throw new Error("No enabled provider supports eSIM")
  let page = 1
  let total = 0
  const rows: Record<string, unknown>[] = []
  // Paginated: walk every page (meta.lastPage tells us when to stop; a hard
  // page cap guards against a misbehaving meta field).
  for (; page <= 200; page++) {
    const json = await mySubwalletGet(resolved.credentials, `/api/esim/catalog/global?page=${page}`)
    if (String(json?.status ?? "").toLowerCase() !== "success" || !Array.isArray(json?.data)) {
      throw new Error(json?.message ?? "mySubwallet global eSIM packages returned a failing status")
    }
    for (const p of json.data as any[]) {
      rows.push({
        id: `package:${p.id}`,
        kind: "package",
        package_id: String(p.id),
        name: p.name ?? null,
        data_quantity: Number(p.data_quantity ?? 0),
        data_unit: p.data_unit ?? null,
        package_validity: Number(p.package_validity ?? 0),
        package_validity_unit: p.package_validity_unit ?? null,
        price_ngn: Number(p.price_ngn ?? 0),
        package_type: p.package_type ?? "DATA-ONLY",
        is_global: 1,
      })
      total++
    }
    const lastPage = Number(json?.meta?.lastPage ?? 1)
    if (!Number.isFinite(lastPage) || page >= lastPage || (json.data as any[]).length === 0) break
  }
  await upsertCacheRows(rows, nativeDB)
  return total
}

// One country's full package catalog (all pages), on demand.
export async function syncEsimCountryPackages(countryId: number, nativeDB?: any): Promise<number> {
  const resolved = await resolveProvider(nativeDB)
  if (!resolved) throw new Error("No enabled provider supports eSIM")
  // Resolve the country's name/code from the cached countries list so package
  // rows carry it for display; fall back to the raw id.
  const countryRow = await d1Query(
    "SELECT country_name, country_code FROM esim_catalog_cache WHERE kind = 'country' AND country_id = ? LIMIT 1",
    [String(countryId)],
    nativeDB,
  )
  const country = (countryRow.results ?? [])[0] as any
  let page = 1
  let total = 0
  const rows: Record<string, unknown>[] = []
  for (; page <= 200; page++) {
    const json = await mySubwalletGet(resolved.credentials, `/api/esim/catalog/by-country/${encodeURIComponent(String(countryId))}?page=${page}`)
    if (String(json?.status ?? "").toLowerCase() !== "success" || !Array.isArray(json?.data)) {
      throw new Error(json?.message ?? "mySubwallet eSIM packages returned a failing status")
    }
    for (const p of json.data as any[]) {
      rows.push({
        id: `package:${p.id}`,
        kind: "package",
        country_id: String(countryId),
        country_code: country?.country_code ?? null,
        country_name: country?.country_name ?? null,
        package_id: String(p.id),
        name: p.name ?? null,
        data_quantity: Number(p.data_quantity ?? 0),
        data_unit: p.data_unit ?? null,
        package_validity: Number(p.package_validity ?? 0),
        package_validity_unit: p.package_validity_unit ?? null,
        price_ngn: Number(p.price_ngn ?? 0),
        package_type: p.package_type ?? "DATA-ONLY",
        is_global: 0,
      })
      total++
    }
    const lastPage = Number(json?.meta?.lastPage ?? 1)
    if (!Number.isFinite(lastPage) || page >= lastPage || (json.data as any[]).length === 0) break
  }
  await upsertCacheRows(rows, nativeDB)
  return total
}

// ── Buy / top-up ─────────────────────────────────────────────────────

export interface EsimBuyParams {
  userId: string
  packageId: string
  transactionPin: string
}

export interface EsimBuyResult {
  success: boolean
  orderId?: string
  message: string
  chargedKobo?: number
  newBalanceKobo?: number
  needsReview?: boolean
  esim?: {
    id: string
    packageName: string
    countryName: string | null
    iccid: string | null
    universalLink: string | null
    activationCode: string | null
    planStatus: number | null
    simApplied: boolean | null
    expiresAt: string | null
  }
}

interface ResolvedPackageContext {
  packageRow: any
  countryName: string | null
  countryCode: string | null
  isTopupParent: boolean
}

async function packageContext(packageId: string, nativeDB?: any): Promise<ResolvedPackageContext> {
  const rowResult = await d1Query(
    "SELECT * FROM esim_catalog_cache WHERE kind = 'package' AND package_id = ? LIMIT 1",
    [packageId],
    nativeDB,
  )
  const packageRow = (rowResult.results ?? [])[0]
  if (!packageRow) throw new Error("That eSIM package is not in the catalog. Refresh and try again.")
  const isTopupParent = /topup/i.test(String(packageRow.package_id))
  return {
    packageRow,
    countryName: packageRow.is_global ? "Global" : packageRow.country_name ?? null,
    countryCode: packageRow.is_global ? null : packageRow.country_code ?? null,
    isTopupParent,
  }
}

export async function buyEsim(params: EsimBuyParams, nativeDB?: any): Promise<EsimBuyResult> {
  // 1. Feature flag + PIN - same gates as every other purchase path.
  if (!(await isFeatureEnabled("service_esim", nativeDB))) {
    return { success: false, message: "This service is currently unavailable. Please try again later." }
  }
  const userResult = await d1Query("SELECT transaction_pin_hash, email FROM users WHERE id = ?", [params.userId], nativeDB)
  const user = userResult.results?.[0]
  if (!user) return { success: false, message: "User not found" }
  if (!user.transaction_pin_hash) {
    return { success: false, message: "Please set a transaction PIN before making purchases" }
  }
  const pinCheck = await checkPinWithLimit(params.userId, params.transactionPin, user.transaction_pin_hash, nativeDB)
  if (!pinCheck.ok) return { success: false, message: pinCheck.message }

  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return { success: false, message: "eSIM purchases are not available right now" }

  // 2. Live re-quote (never the cached price) + markup -> final charge.
  const markupPct = await getSettingNumber("esim_markup_pct", 5, nativeDB)
  let quote
  try {
    quote = await quotePackagePrice(params.packageId, nativeDB)
  } catch (err) {
    return { success: false, message: err instanceof Error ? err.message : "Could not fetch a live price" }
  }
  const chargedKobo = applyMarkup(quote.priceKobo, markupPct)
  const context = await packageContext(params.packageId, nativeDB)

  // 3. Order row + wallet debit BEFORE the provider call.
  const orderId = randomUUID()
  await d1Query(
    `INSERT INTO esim_orders
      (id, user_id, provider_key, package_id, package_name, package_type, country_code, country_name,
       provider_price_kobo, charged_kobo, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    [
      orderId, params.userId, resolved.providerKey, params.packageId, quote.packageName, quote.packageType,
      context.countryCode, context.countryName, quote.priceKobo, chargedKobo,
    ],
    nativeDB,
  )
  const debit = await debitWallet(
    {
      userId: params.userId,
      amountKobo: chargedKobo,
      type: "purchase",
      reference: `ZPESIM-${orderId}`,
      relatedOrderId: orderId,
      metadata: { service: "esim", packageId: params.packageId },
    },
    nativeDB,
  )
  if (!debit.success) {
    await d1Query(
      `UPDATE esim_orders SET status = 'failed', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [debit.message ?? "Insufficient wallet balance", orderId],
      nativeDB,
    )
    return { success: false, message: debit.message ?? "Insufficient wallet balance", orderId }
  }

  // 4. THE provider call - exactly once, never retried (non-idempotent).
  //    Sandbox failure simulation hook keeps the sandbox testable.
  const isSandbox = /sandbox\./i.test(String(resolved.credentials.baseUrl ?? "")) ||
    String(resolved.credentials.apiKey ?? "").startsWith("sk_test_")
  const body: Record<string, unknown> = {
    package_id: params.packageId,
    package_type: quote.packageType,
  }
  if (isSandbox) body["sandbox_status"] = resolved.credentials.sandboxStatus === "fail" ? "fail" : "success"
  const providerResult = await mySubwalletPostOnce(resolved.credentials, "/api/esim/buy", body)

  if (!providerResult.ok) {
    // Timeout / unknown / unparseable. The debit stands; NO refund, NO re-buy.
    // Reconcile matches GET /api/esim/my to find whether the buy landed.
    await d1Query(
      `UPDATE esim_orders SET status = 'needs_review', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [`NEEDS_REVIEW: eSIM buy outcome unknown (${providerResult.errorMessage}). Do NOT refund or re-buy until matched against My eSIMs.`, orderId],
      nativeDB,
    )
    return {
      success: false,
      needsReview: true,
      orderId,
      message: "Your payment went through but the eSIM status is unknown. Our team is checking it - do not retry this purchase.",
    }
  }

  const json = providerResult.json
  const status = String(json?.status ?? "").toLowerCase()

  if (status === "fail") {
    // CLEAR fail from the provider: nothing was sold. Refund.
    await refundWallet(
      { userId: params.userId, amountKobo: chargedKobo, reference: `ZPESIMREF-${orderId}`, relatedOrderId: orderId },
      nativeDB,
    )
    await d1Query(
      `UPDATE esim_orders SET status = 'refunded', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [json?.message ?? "mySubwallet returned a failing status", orderId],
      nativeDB,
    )
    return { success: false, message: `${json?.message ?? "The eSIM purchase failed"}. Your wallet has been refunded.`, orderId }
  }

  const data = json?.data ?? {}
  const planStatus = data.plan_status != null ? Number(data.plan_status) : null
  const provisioning = planStatus === 0 || !data.universal_link

  await d1Query(
    `UPDATE esim_orders SET
      provider_esim_id = ?, transid = ?, iccid = ?, universal_link = ?, activation_code = ?,
      plan_status = ?, sim_applied = ?, provider_price_kobo = ?, charged_kobo = ?,
      status = ?, expires_at = ?, updated_at = datetime('now')
     WHERE id = ?`,
    [
      data.id != null ? String(data.id) : null,
      data.transid ?? null,
      data.iccid ? String(data.iccid) : null,
      data.universal_link ? String(data.universal_link) : null,
      data.activation_code ? String(data.activation_code) : null,
      planStatus,
      data.sim_applied === true ? 1 : data.sim_applied === false ? 0 : null,
      quote.priceKobo,
      chargedKobo,
      provisioning ? "provisioning" : "success",
      data.expires_at ? String(data.expires_at) : null,
      orderId,
    ],
    nativeDB,
  )

  const email = user.email as string | undefined
  if (email) {
    runAfterResponse(() =>
      sendPurchaseReceiptEmail(email, {
        serviceType: "esim",
        recipient: context.countryName ?? "Global eSIM",
        amountNaira: chargedKobo / 100,
        status: provisioning ? "success" : "success",
      }).catch((err) => console.error("[esimService] Receipt email failed:", err)),
    )
  }

  return {
    success: true,
    orderId,
    message: provisioning
      ? "Your eSIM is being prepared. The install QR appears on this page as soon as it is ready."
      : "Your eSIM is ready. Scan the QR or use the install link below.",
    chargedKobo,
    newBalanceKobo: debit.newBalanceKobo,
    esim: {
      id: String(orderId),
      packageName: quote.packageName,
      countryName: context.countryName,
      iccid: data.iccid ? String(data.iccid) : null,
      universalLink: data.universal_link ? String(data.universal_link) : null,
      activationCode: data.activation_code ? String(data.activation_code) : null,
      planStatus,
      simApplied: data.sim_applied === true,
      expiresAt: data.expires_at ? String(data.expires_at) : null,
    },
  }
}

export interface EsimTopupParams {
  userId: string
  parentOrderId: string
  packageId: string
  transactionPin: string
}

export async function topupEsim(params: EsimTopupParams, nativeDB?: any): Promise<EsimBuyResult> {
  if (!(await isFeatureEnabled("service_esim", nativeDB))) {
    return { success: false, message: "This service is currently unavailable. Please try again later." }
  }
  const parentResult = await d1Query(
    "SELECT * FROM esim_orders WHERE id = ? AND user_id = ? LIMIT 1",
    [params.parentOrderId, params.userId],
    nativeDB,
  )
  const parent = (parentResult.results ?? [])[0]
  if (!parent) return { success: false, message: "eSIM not found" }
  if (parent.provider_esim_id == null) {
    return { success: false, message: "This eSIM has not finished provisioning yet. Try again shortly." }
  }

  const userResult = await d1Query("SELECT transaction_pin_hash, email FROM users WHERE id = ?", [params.userId], nativeDB)
  const user = userResult.results?.[0]
  if (!user) return { success: false, message: "User not found" }
  const pinCheck = await checkPinWithLimit(params.userId, params.transactionPin, user.transaction_pin_hash, nativeDB)
  if (!pinCheck.ok) return { success: false, message: pinCheck.message }

  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return { success: false, message: "eSIM top-ups are not available right now" }

  const markupPct = await getSettingNumber("esim_markup_pct", 5, nativeDB)
  let quote
  try {
    quote = await quotePackagePrice(params.packageId, nativeDB)
  } catch (err) {
    return { success: false, message: err instanceof Error ? err.message : "Could not fetch a live price" }
  }
  const chargedKobo = applyMarkup(quote.priceKobo, markupPct)

  const orderId = randomUUID()
  await d1Query(
    `INSERT INTO esim_orders
      (id, user_id, provider_key, package_id, package_name, package_type, country_code, country_name,
       provider_price_kobo, charged_kobo, status, parent_order_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [
      orderId, params.userId, resolved.providerKey, params.packageId, quote.packageName, quote.packageType,
      parent.country_code ?? null, parent.country_name ?? null, quote.priceKobo, chargedKobo, params.parentOrderId,
    ],
    nativeDB,
  )
  const debit = await debitWallet(
    {
      userId: params.userId,
      amountKobo: chargedKobo,
      type: "purchase",
      reference: `ZPESIM-${orderId}`,
      relatedOrderId: orderId,
      metadata: { service: "esim_topup", parentOrderId: params.parentOrderId, packageId: params.packageId },
    },
    nativeDB,
  )
  if (!debit.success) {
    await d1Query(
      `UPDATE esim_orders SET status = 'failed', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [debit.message ?? "Insufficient wallet balance", orderId],
      nativeDB,
    )
    return { success: false, message: debit.message ?? "Insufficient wallet balance", orderId }
  }

  const isSandbox = /sandbox\./i.test(String(resolved.credentials.baseUrl ?? "")) ||
    String(resolved.credentials.apiKey ?? "").startsWith("sk_test_")
  const body: Record<string, unknown> = {
    parent_esim_id: Number(parent.provider_esim_id),
    package_id: params.packageId,
    package_type: quote.packageType,
  }
  if (isSandbox) body["sandbox_status"] = resolved.credentials.sandboxStatus === "fail" ? "fail" : "success"
  const providerResult = await mySubwalletPostOnce(resolved.credentials, "/api/esim/topup", body)

  if (!providerResult.ok) {
    await d1Query(
      `UPDATE esim_orders SET status = 'needs_review', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [`NEEDS_REVIEW: eSIM top-up outcome unknown (${providerResult.errorMessage}). Do NOT refund or re-buy until matched against My eSIMs.`, orderId],
      nativeDB,
    )
    return {
      success: false,
      needsReview: true,
      orderId,
      message: "Your payment went through but the top-up status is unknown. Our team is checking it - do not retry this purchase.",
    }
  }

  const json = providerResult.json
  const status = String(json?.status ?? "").toLowerCase()
  if (status === "fail") {
    await refundWallet(
      { userId: params.userId, amountKobo: chargedKobo, reference: `ZPESIMREF-${orderId}`, relatedOrderId: orderId },
      nativeDB,
    )
    await d1Query(
      `UPDATE esim_orders SET status = 'refunded', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [json?.message ?? "mySubwallet returned a failing status", orderId],
      nativeDB,
    )
    return { success: false, message: `${json?.message ?? "The eSIM top-up failed"}. Your wallet has been refunded.`, orderId }
  }

  const data = json?.data ?? {}
  const planStatus = data.plan_status != null ? Number(data.plan_status) : null
  const provisioning = planStatus === 0 || (!data.universal_link && !data.iccid)

  await d1Query(
    `UPDATE esim_orders SET
      provider_esim_id = ?, transid = ?, iccid = ?, universal_link = ?, activation_code = ?,
      plan_status = ?, sim_applied = ?, provider_price_kobo = ?, charged_kobo = ?,
      status = ?, expires_at = ?, updated_at = datetime('now')
     WHERE id = ?`,
    [
      data.id != null ? String(data.id) : null,
      data.transid ?? null,
      data.iccid ? String(data.iccid) : null,
      data.universal_link ? String(data.universal_link) : null,
      data.activation_code ? String(data.activation_code) : null,
      planStatus,
      data.sim_applied === true ? 1 : data.sim_applied === false ? 0 : null,
      quote.priceKobo,
      chargedKobo,
      provisioning ? "provisioning" : "success",
      data.expires_at ? String(data.expires_at) : null,
      orderId,
    ],
    nativeDB,
  )

  return {
    success: true,
    orderId,
    message: provisioning ? "Top-up received and is being applied." : "Top-up successful. Your data is ready to use.",
    chargedKobo,
    newBalanceKobo: debit.newBalanceKobo,
  }
}

// ── Reads for the pages ──────────────────────────────────────────────

export interface MyEsim {
  id: string
  packageName: string
  packageType: string
  countryName: string | null
  iccid: string | null
  universalLink: string | null
  activationCode: string | null
  planStatus: number | null
  status: string
  parentOrderId: string | null
  chargedKobo: number
  createdAt: string
  expiresAt: string | null
  topups: MyEsim[]
}

// Owner-only: the page route checks the session and passes userId; every
// query is scoped by user_id, and activation codes/universal links are only
// ever returned here - never logged, never sent anywhere else.
export async function listMyEsims(userId: string, nativeDB?: any): Promise<MyEsim[]> {
  const result = await d1Query(
    `SELECT * FROM esim_orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`,
    [userId],
    nativeDB,
  )
  const rows = (result.results ?? []) as any[]
  const roots = rows.filter((r) => !r.parent_order_id)
  const byParent = new Map<string, any[]>()
  for (const r of rows) {
    if (!r.parent_order_id) continue
    const list = byParent.get(String(r.parent_order_id)) ?? []
    list.push(r)
    byParent.set(String(r.parent_order_id), list)
  }
  return roots.map((r) => ({
    id: String(r.id),
    packageName: String(r.package_name),
    packageType: String(r.package_type),
    countryName: r.country_name ? String(r.country_name) : null,
    iccid: r.iccid ? String(r.iccid) : null,
    universalLink: r.universal_link ? String(r.universal_link) : null,
    activationCode: r.activation_code ? String(r.activation_code) : null,
    planStatus: r.plan_status != null ? Number(r.plan_status) : null,
    status: String(r.status),
    parentOrderId: null,
    chargedKobo: Number(r.charged_kobo ?? 0),
    createdAt: String(r.created_at),
    expiresAt: r.expires_at ? String(r.expires_at) : null,
    topups: (byParent.get(String(r.id)) ?? []).map((t) => ({
      id: String(t.id),
      packageName: String(t.package_name),
      packageType: String(t.package_type),
      countryName: null,
      iccid: t.iccid ? String(t.iccid) : null,
      universalLink: t.universal_link ? String(t.universal_link) : null,
      activationCode: t.activation_code ? String(t.activation_code) : null,
      planStatus: t.plan_status != null ? Number(t.plan_status) : null,
      status: String(t.status),
      parentOrderId: String(t.parent_order_id),
      chargedKobo: Number(t.charged_kobo ?? 0),
      createdAt: String(t.created_at),
      expiresAt: t.expires_at ? String(t.expires_at) : null,
      topups: [],
    })),
  }))
}

export interface EsimUsage {
  initialDataQuantity: number
  initialDataUnit: string
  remainingDataQuantity: number
  remainingDataUnit: string
  usedBytes: number | null
  totalBytes: number | null
  lastUpdatedAt: string | null
}

export async function getEsimUsage(userId: string, orderId: string, nativeDB?: any): Promise<EsimUsage | null> {
  // Ownership first: only the owner's rows can be queried against the provider.
  const orderResult = await d1Query(
    "SELECT provider_esim_id, provider_key FROM esim_orders WHERE id = ? AND user_id = ? LIMIT 1",
    [orderId, userId],
    nativeDB,
  )
  const order = (orderResult.results ?? [])[0]
  if (!order || order.provider_esim_id == null) return null
  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return null
  const json = await mySubwalletGet(resolved.credentials, `/api/esim/my/${encodeURIComponent(String(order.provider_esim_id))}/usage`)
  if (String(json?.status ?? "").toLowerCase() !== "success" || !json?.data) return null
  const d = json.data
  return {
    initialDataQuantity: Number(d.initial_data_quantity ?? 0),
    initialDataUnit: String(d.initial_data_unit ?? "GB"),
    remainingDataQuantity: Number(d.rem_data_quantity ?? 0),
    remainingDataUnit: String(d.rem_data_unit ?? "GB"),
    usedBytes: d.used_bytes != null ? Number(d.used_bytes) : null,
    totalBytes: d.total_bytes != null ? Number(d.total_bytes) : null,
    lastUpdatedAt: d.last_updated_at ? String(d.last_updated_at) : null,
  }
}

export interface EsimTopupPlan {
  id: string
  name: string
  dataQuantity: number
  dataUnit: string
  validity: number
  validityUnit: string
  priceNgn: number
  packageType: "DATA-ONLY" | "DATA-VOICE-SMS"
}

export async function listTopupPlans(userId: string, orderId: string, nativeDB?: any): Promise<EsimTopupPlan[]> {
  const orderResult = await d1Query(
    "SELECT provider_esim_id FROM esim_orders WHERE id = ? AND user_id = ? LIMIT 1",
    [orderId, userId],
    nativeDB,
  )
  const order = (orderResult.results ?? [])[0]
  if (!order || order.provider_esim_id == null) return []
  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return []
  const json = await mySubwalletGet(resolved.credentials, `/api/esim/my/${encodeURIComponent(String(order.provider_esim_id))}/topup-plans`)
  if (String(json?.status ?? "").toLowerCase() !== "success" || !Array.isArray(json?.data)) return []
  return (json.data as any[]).map((p) => ({
    id: String(p.id),
    name: String(p.name ?? ""),
    dataQuantity: Number(p.data_quantity ?? 0),
    dataUnit: String(p.data_unit ?? "GB"),
    validity: Number(p.package_validity ?? 0),
    validityUnit: String(p.package_validity_unit ?? "Day"),
    priceNgn: Number(p.price_ngn ?? 0),
    packageType: p.package_type === "DATA-VOICE-SMS" ? "DATA-VOICE-SMS" : "DATA-ONLY",
  }))
}

// ── Reconciliation (cron) ────────────────────────────────────────────

// a) Provisioning poll: plan_status 0 orders await universal_link. Refreshes
//    each row from GET /api/esim/my/{id}.
async function reconcileProvisioning(nativeDB?: any): Promise<number> {
  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return 0
  const pending = await d1Query(
    `SELECT id, user_id, provider_esim_id FROM esim_orders
      WHERE status = 'provisioning' AND provider_esim_id IS NOT NULL LIMIT 10`,
    [],
    nativeDB,
  )
  let resolvedCount = 0
  for (const row of (pending.results ?? []) as any[]) {
    try {
      const json = await mySubwalletGet(resolved.credentials, `/api/esim/my/${encodeURIComponent(String(row.provider_esim_id))}`)
      if (String(json?.status ?? "").toLowerCase() !== "success" || !json?.data) continue
      const d = json.data
      const ready = Number(d.plan_status) === 1 && !!d.universal_link
      await d1Query(
        `UPDATE esim_orders SET
          universal_link = COALESCE(?, universal_link), activation_code = COALESCE(?, activation_code),
          iccid = COALESCE(?, iccid), plan_status = ?, sim_applied = ?, expires_at = COALESCE(?, expires_at),
          status = ?, updated_at = datetime('now')
         WHERE id = ? AND status = 'provisioning'`,
        [
          d.universal_link ? String(d.universal_link) : null,
          d.activation_code ? String(d.activation_code) : null,
          d.iccid ? String(d.iccid) : null,
          d.plan_status != null ? Number(d.plan_status) : null,
          d.sim_applied === true ? 1 : d.sim_applied === false ? 0 : null,
          d.expires_at ? String(d.expires_at) : null,
          ready ? "success" : "provisioning",
          row.id,
        ],
        nativeDB,
      )
      resolvedCount++
    } catch {
      // Provider unreachable for this one eSIM - the next cron tick retries.
    }
  }
  return resolvedCount
}

// b) needs_review matching: orders whose buy returned an unknown outcome are
//    matched against GET /api/esim/my (newest first, our account only) by
//    package name within the order's time window. A match proves the buy
//    landed; no match after 6 hours keeps the order flagged for an admin.
async function reconcileNeedsReview(nativeDB?: any): Promise<{ matched: number; flagged: number }> {
  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return { matched: 0, flagged: 0 }
  const awaiting = await d1Query(
    `SELECT id, user_id, package_name, charged_kobo, created_at FROM esim_orders
      WHERE status = 'needs_review' AND provider_esim_id IS NULL
        AND datetime(created_at) >= datetime('now', '-24 hours') LIMIT 10`,
    [],
    nativeDB,
  )
  let matched = 0
  let flagged = 0
  const mine = await (async () => {
    try {
      const json = await mySubwalletGet(resolved.credentials, "/api/esim/my")
      if (String(json?.status ?? "").toLowerCase() !== "success" || !Array.isArray(json?.data)) return []
      return json.data as any[]
    } catch {
      return []
    }
  })()

  for (const row of (awaiting.results ?? []) as any[]) {
    const createdAt = Date.parse(String(row.created_at).replace(" ", "T") + "Z")
    const windowStart = Number.isNaN(createdAt) ? Date.now() - 10 * 60_000 : createdAt - 2 * 60_000
    // Match by package name and time window (the buy response is the only
    // thing that carries a transid, and we never got one). Newest first.
    const match = mine
      .slice()
      .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))
      .find((e) => {
        if (String(e.package_name ?? "") !== String(row.package_name)) return false
        const ts = Date.parse(String(e.created_at ?? "").replace(" ", "T").replace("Z", ""))
        if (Number.isNaN(ts)) return false
        return ts >= windowStart && ts <= windowStart + 60 * 60_000
      })
    if (match) {
      await d1Query(
        `UPDATE esim_orders SET
          provider_esim_id = ?, transid = ?, iccid = COALESCE(?, iccid),
          universal_link = COALESCE(?, universal_link), activation_code = COALESCE(?, activation_code),
          plan_status = ?, sim_applied = ?, status = ?, updated_at = datetime('now')
         WHERE id = ? AND status = 'needs_review'`,
        [
          match.id != null ? String(match.id) : null,
          match.transid ?? null,
          match.iccid ? String(match.iccid) : null,
          match.universal_link ? String(match.universal_link) : null,
          match.activation_code ? String(match.activation_code) : null,
          match.plan_status != null ? Number(match.plan_status) : null,
          match.sim_applied === true ? 1 : match.sim_applied === false ? 0 : null,
          Number(match.plan_status) === 1 && match.universal_link ? "success" : "provisioning",
          row.id,
        ],
        nativeDB,
      )
      matched++
    } else {
      const ageHours = (Date.now() - (Number.isNaN(createdAt) ? Date.now() : createdAt)) / 3_600_000
      if (ageHours >= 6) {
        await d1Query(
          `UPDATE esim_orders SET
            failure_reason = 'NEEDS_REVIEW: no matching eSIM found on the provider after 6 hours. Verify on the mySubwallet dashboard, then refund or resolve manually.',
            updated_at = datetime('now')
           WHERE id = ? AND status = 'needs_review'`,
          [row.id],
          nativeDB,
        )
        flagged++
      }
    }
  }
  return { matched, flagged }
}

export async function reconcileEsims(nativeDB?: any): Promise<{ provisioningChecked: number; matched: number; flagged: number }> {
  const provisioningChecked = await reconcileProvisioning(nativeDB)
  const { matched, flagged } = await reconcileNeedsReview(nativeDB)
  return { provisioningChecked, matched, flagged }
}
