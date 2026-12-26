// src/services/providers/vtu/nomba.ts
// Nomba VTU adapter - implements IVtuProviderAdapter.
//
// Covers Nomba's bill-payment ("Airtime & Data Vending" + "Cable & Bill
// Payments") products. SUPPORTED SERVICES (verified against
// developer.nomba.com, December 2026): airtime, data, cable TV,
// electricity, and betting wallet funding. Nomba has NO exam-pin, NO
// ePIN, and NO international top-up products - those service types are
// deliberately absent from supportsServices, which is what stops the
// router from ever routing them here (a wrong "yes" in this list sends
// live traffic Nomba will reject; a wrong "no" silently hides a working
// service).
//
// ENDPOINTS (all field names verified, not guessed - Nomba's v1 bill
// endpoints are DEPRECATED in favor of v2, so this adapter calls v2):
//   POST /v2/bill/topup        airtime:  { amount (NAIRA), phoneNumber,
//                                          network: "GLO"|"MTN"|"9MOBILE"|"AIRTEL",
//                                          merchantTxRef (idempotency key), senderName }
//   POST /v2/bill/data         data:     { productId (REQUIRED for new integrations  - 
//                                          from GET /v1/bill/data-plan/{telco}; the
//                                          amount field is deprecated/ambiguous),
//                                          phoneNumber, network, merchantTxRef, senderName }
//   POST /v2/bill/cabletv      cable:    { cableTvType ("dstv"|"gotv"|"startimes"|"showmax"),
//                                          merchantTxRef, payerName, productId (preferred),
//                                          amount (used only when productId absent),
//                                          customerId (smartcard/IUC number) }
//   POST /v2/bill/electricity  power:    { disco (Nomba's own disco id, e.g. "jed"  - 
//                                          from GET /v1/bill/electricity/discos),
//                                          merchantTxRef, payerName, amount (NAIRA),
//                                          customerId (meter number), meterType ("prepaid"|"postpaid") }
//   POST /v2/bill/betting      betting:  { bettingProvider (Nomba's own provider id, e.g.
//                                          "bet9ja" - from GET /v1/bill/betting/providers),
//                                          merchantTxRef, payerName, amount (NAIRA),
//                                          customerId (betting user id), phoneNumber? }
//   GET  /v1/transactions/accounts/single?merchantTxRef=|transactionRef=
//                              requery a transaction by OUR reference or Nomba's id.
//
// AMOUNT UNITS: every Nomba amount field is in NAIRA (major units  - 
// e.g. 200 = ₦200). VTpass/Korapay in this codebase also take naira;
// Paystack takes kobo - this genuinely varies per provider, so the
// kobo->naira conversion happens ONLY here and the neutral interface
// stays kobo end to end.
//
// isPending CONTRACT (load-bearing for the reconciliation cron - see the
// long comment on VtuPurchaseResult.isPending in vtu/types.ts): Nomba's
// documented outflow statuses are SUCCESS (delivered, HTTP 200),
// PENDING_BILLING (still processing, HTTP 201), PAYMENT_FAILED,
// CANCELLED, REVERSED_BY_VENDOR and REFUND. Their docs additionally say:
// any UNDOCUMENTED data.status must be treated as PENDING_BILLING (wait
// for webhook/requery), and status values compare case-insensitively.
// Mapping below follows that exactly - a "SUCCESS" response is a final
// delivery, everything else that Nomba accepted is isPending: true (the
// router/purchaseFlow park the order as pending and the reconcile cron
// resolves it via checkStatus), and only outright rejections are
// success: false (safe to fall through to the next provider, since the
// debit never happened).

import { fetchWithRetry } from "@/lib/fetch-with-retry"
import { buildNombaAuthHeaders, NombaCredentialsMissingError } from "@/src/services/providers/nomba-auth"
import {
  isAmbiguousHttpStatus,
  isPreSendNetworkError,
  resolveSentOutcomeByRequery,
  unconfirmedPurchaseResult,
} from "@/src/services/providers/vtu/ambiguousSend"
import type {
  IVtuProviderAdapter,
  VtuPurchaseRequest,
  VtuPurchaseResult,
  VtuStatusResult,
  VtuProviderCredentials,
  VtuDeliveredData,
} from "@/src/services/providers/vtu/types"

// Same "strip everything but letters/digits, lowercase" normalization
// planNormalization.ts uses for network/biller names - our platform
// labels ("MTN", "9mobile", "Startimes", "Bet9ja") and Nomba's
// identifiers live in different spellings, and this is what makes
// "Startimes" and "startimes" resolve to the same catalog entry.
function normalizeName(raw: string): string {
  return String(raw ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "")
}

// Nomba's telco enum is exactly GLO | MTN | 9MOBILE | AIRTEL (v2 bill
// endpoints also accept lowercase). Etisalat is Nomba's 9MOBILE.
function resolveNetwork(networkOrBiller: string): string | null {
  const key = normalizeName(networkOrBiller)
  if (["mtn", "glo", "globacom", "airtel", "9mobile", "etisalat", "9mob"].includes(key)) {
    if (key === "etisalat") return "9MOBILE"
    return key.toUpperCase()
  }
  return null
}

// Nomba's cable TV provider types: dstv, gotv, startimes, showmax.
function resolveCableTvType(networkOrBiller: string): string | null {
  const key = normalizeName(networkOrBiller)
  if (["dstv", "gotv", "startimes", "showmax"].includes(key)) return key
  return null
}

// ---------------------------------------------------------------------------
// Live catalog caches (discos, betting providers). Nomba's docs are
// explicit that these catalogs change at any time and must never be
// hardcoded (see the Fetch Data Plans warning), so the adapter fetches
// them live and caches briefly in-memory, the same pattern pairgate.ts
// uses for its betting slug list. A failed fetch is NOT cached - the
// next purchase retries rather than being stuck on an empty map for the
// whole TTL window.
// ---------------------------------------------------------------------------
interface CatalogCache<T> {
  at: number
  entries: T
}
const CATALOG_TTL_MS = 10 * 60_000 // 10 minutes
let discoCache: CatalogCache<Map<string, string>> | null = null // normalized name/id -> Nomba disco id
let bettingProviderCache: CatalogCache<Map<string, string>> | null = null // normalized name/id -> Nomba provider id

async function fetchDiscoMap(authHeaders: Record<string, string>, baseUrl: string): Promise<Map<string, string>> {
  if (discoCache && Date.now() - discoCache.at < CATALOG_TTL_MS) return discoCache.entries
  const res = await fetchWithRetry(
    `${baseUrl}/v1/bill/electricity/discos`,
    { method: "GET", headers: authHeaders },
    { retries: 2, timeoutMs: 10_000 },
  )
  const json = (await res.json().catch(() => null)) as any
  const list: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json?.data?.results) ? json.data.results : []
  if (!res.ok || list.length === 0) {
    throw new Error("Couldn't load Nomba's electricity provider (disco) list right now.")
  }
  const byKey = new Map<string, string>()
  for (const d of list) {
    if (!d?.id) continue
    // Match on the disco's own id ("jed") and on every word-ish token of
    // its name ("Jos Electric (JEDC)" -> jos, electric, jedc), so both
    // our short code (JEDC) and a full label resolve.
    byKey.set(normalizeName(String(d.id)), String(d.id))
    for (const token of normalizeName(String(d.name ?? "")).match(/[a-z0-9]+/g) ?? []) {
      if (token.length >= 3 && !byKey.has(token)) byKey.set(token, String(d.id))
    }
  }
  discoCache = { at: Date.now(), entries: byKey }
  return byKey
}

async function fetchBettingProviderMap(authHeaders: Record<string, string>, baseUrl: string): Promise<Map<string, string>> {
  if (bettingProviderCache && Date.now() - bettingProviderCache.at < CATALOG_TTL_MS) return bettingProviderCache.entries
  const res = await fetchWithRetry(
    `${baseUrl}/v1/bill/betting/providers`,
    { method: "GET", headers: authHeaders },
    { retries: 2, timeoutMs: 10_000 },
  )
  const json = (await res.json().catch(() => null)) as any
  const list: any[] = Array.isArray(json?.data) ? json.data : []
  if (!res.ok || list.length === 0) {
    throw new Error("Couldn't load Nomba's betting provider list right now.")
  }
  const byKey = new Map<string, string>()
  for (const p of list) {
    // bettingProvider is sent Nomba's own provider id (the "id"/
    // "biller_id" field, e.g. "bet9ja") - never our label lowercased.
    if (!p?.id) continue
    byKey.set(normalizeName(String(p.id)), String(p.id))
    if (p.lookup_id) byKey.set(normalizeName(String(p.lookup_id)), String(p.id))
    if (p.name) byKey.set(normalizeName(String(p.name)), String(p.id))
  }
  bettingProviderCache = { at: Date.now(), entries: byKey }
  return byKey
}

// Electricity tokens arrive inside data.meta with field names that vary
// per disco/vendor and casing that varies per endpoint - exactly the
// inconsistency the vtpass.ts extractDeliveredData comment warns about.
// Check every known shape rather than one, so a token the customer paid
// for is never silently dropped.
function extractElectricityDeliveredData(json: any): VtuDeliveredData | undefined {
  const data = json?.data ?? {}
  const meta = data.meta ?? json?.meta ?? {}
  const token =
    meta.phcnToken ??
    meta.PHCNToken ??
    meta.token ??
    meta.Token ??
    meta.purchased_code ??
    data.phcnToken ??
    data.token
  const units =
    meta.units ??
    meta.Units ??
    meta.unitsPurchased ??
    meta.purchasedUnits ??
    data.units
  if (token || units) {
    return {
      token: token != null ? String(token) : undefined,
      units: units != null ? String(units) : undefined,
    }
  }
  return undefined
}

// Maps a Nomba transaction status (case-insensitive, per their response
// codes guide) to "success" | "pending" | "failed".
function mapNombaStatus(raw: unknown): "success" | "pending" | "failed" {
  const status = String(raw ?? "").toUpperCase()
  if (status === "SUCCESS" || status === "PAYMENT_SUCCESSFUL") return "success"
  if (status === "PAYMENT_FAILED" || status === "CANCELLED" || status === "REFUND" || status === "REVERSED_BY_VENDOR") return "failed"
  // PENDING_BILLING and anything undocumented: Nomba's own guidance is
  // to treat them as still-processing and wait for the webhook/requery.
  return "pending"
}

// Our neutral service type -> Nomba's v2 bill path segment. Note
// "cable" maps to "cabletv" - the paths are NOT mechanically derivable
// from the service type names.
const V2_BILL_PATH: Record<string, string> = {
  airtime: "topup",
  data: "data",
  cable: "cabletv",
  electricity: "electricity",
  betting: "betting",
}

// Shared requery used by checkStatus and purchase()'s ambiguous paths.
// Nomba has no "fetch by merchantTxRef" bill endpoint; the
// transaction-status lookup is GET /v1/transactions/accounts/single,
// which filters by transactionRef (Nomba's own transaction id) OR
// merchantTxRef (our reference). The reference passed here is either
// Nomba's transaction id (stored in vtu_orders.provider_reference by
// purchase()) or our own ZPORD-<id> reference (passed by
// orphanedOrders.ts for orders whose process died before a provider
// reference was stored), so both lookups are attempted. A 404 from both
// means Nomba does not know the transaction (yet) - "pending", never
// "failed": silence is not evidence the order failed (see
// orphanedOrders.ts's header).
async function checkStatusImpl(providerReference: string, credentials: VtuProviderCredentials): Promise<VtuStatusResult> {
  let auth
  try {
    auth = await buildNombaAuthHeaders(credentials)
  } catch (err) {
    if (err instanceof NombaCredentialsMissingError) {
      // Not configured means never answerable, not "the order failed" -
      // "failed" here would make the reconcile cron refund an unverified
      // order, so it stays pending for an admin to resolve.
      return { status: "pending", message: err.message }
    }
    return { status: "pending", message: err instanceof Error ? err.message : "Nomba authentication failed; requery blocked" }
  }

  try {
    const looksLikeOurRef = providerReference.startsWith("ZPORD-") || providerReference.startsWith("ZPREF-") || providerReference.startsWith("ZPWF-")
    const attempts = looksLikeOurRef
      ? [`merchantTxRef=${encodeURIComponent(providerReference)}`]
      : [`transactionRef=${encodeURIComponent(providerReference)}`, `merchantTxRef=${encodeURIComponent(providerReference)}`]

    let json: any = null
    let notFound = false
    for (const query of attempts) {
      const res = await fetchWithRetry(
        `${auth.baseUrl}/v1/transactions/accounts/single?${query}`,
        { method: "GET", headers: auth.headers },
        { retries: 2, timeoutMs: 10_000 },
      )
      json = (await res.json().catch(() => null)) as any
      if (res.ok && json?.data) break
      if (res.status === 404) notFound = true
      json = null
    }

    if (!json?.data) {
      return {
        status: "pending",
        message: notFound
          ? "Nomba has no transaction for this reference yet"
          : "Could not reach Nomba's transaction status endpoint",
        raw: json,
      }
    }

    const data = json.data
    const mapped = mapNombaStatus(data.status)
    // A requery can reveal a token that wasn't available at purchase
    // time (electricity tokens in particular sometimes only resolve on
    // requery with some aggregators) - extract it on every requery.
    const deliveredData = extractElectricityDeliveredData(json)
    return {
      status: mapped,
      message: data.gatewayMessage ?? json?.description ?? "",
      deliveredData: mapped === "success" ? deliveredData : undefined,
      raw: json,
    }
  } catch (err) {
    // Timeout / connection error while requerying: UNKNOWN, not failed.
    // Never interpret "could not ask" as "failed".
    return {
      status: "pending",
      message: err instanceof Error ? `Nomba requery unreachable: ${err.message}` : "Nomba requery unreachable; will retry",
    }
  }
}

export const nombaAdapter: IVtuProviderAdapter = {
  key: "nomba",
  label: "Nomba",
  supportsServices: ["airtime", "data", "cable", "electricity", "betting"],
  async purchase(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): Promise<VtuPurchaseResult> {
    let auth
    try {
      auth = await buildNombaAuthHeaders(credentials)
    } catch (err) {
      if (err instanceof NombaCredentialsMissingError) {
        return { success: false, message: err.message }
      }
      return { success: false, message: err instanceof Error ? err.message : "Nomba authentication failed" }
    }

    try {
      let body: Record<string, unknown> | null = null

      switch (req.serviceType) {
        case "airtime": {
          const network = resolveNetwork(req.networkOrBiller)
          if (!network) {
            return { success: false, message: `Nomba does not support network "${req.networkOrBiller}" for airtime (supported: MTN, GLO, AIRTEL, 9MOBILE).` }
          }
          body = {
            amount: req.amountKobo / 100, // NAIRA
            phoneNumber: req.recipient,
            network,
            merchantTxRef: req.internalReference, // their idempotency key
            senderName: "ZamoraxPay",
          }
          break
        }
        case "data": {
          const network = resolveNetwork(req.networkOrBiller)
          if (!network) {
            return { success: false, message: `Nomba does not support network "${req.networkOrBiller}" for data (supported: MTN, GLO, AIRTEL, 9MOBILE).` }
          }
          if (!req.planCode) {
            // Nomba v2 resolves the bundle by productId (from their data
            // plan catalog) - there is no reliable amount-only fallback
            // (docs mark `amount` deprecated because multiple plans can
            // share a price). No plan code = nothing safe to send.
            return { success: false, message: "Nomba data purchases require a mapped plan code (productId). Sync Nomba's data plans in the Admin Panel first." }
          }
          body = {
            productId: req.planCode, // Nomba's own productId, via provider_plan_mappings
            phoneNumber: req.recipient,
            network,
            merchantTxRef: req.internalReference,
            senderName: "ZamoraxPay",
          }
          break
        }
        case "cable": {
          const cableTvType = resolveCableTvType(req.networkOrBiller)
          if (!cableTvType) {
            return { success: false, message: `Nomba does not support cable provider "${req.networkOrBiller}" (supported: DSTV, GOTV, Startimes, Showmax).` }
          }
          body = {
            cableTvType,
            merchantTxRef: req.internalReference,
            payerName: req.recipientName ?? "ZamoraxPay Customer",
            // productId (Nomba's cableTvProduct catalog id, via
            // provider_plan_mappings) selects the exact package; amount
            // is only a fallback for when no productId mapping exists,
            // and Nomba rejects ambiguous amount-only selections itself.
            ...(req.planCode ? { productId: req.planCode } : { amount: req.amountKobo / 100 }),
            customerId: req.recipient, // smartcard / IUC number
          }
          break
        }
        case "electricity": {
          const discoMap = await fetchDiscoMap(auth.headers, auth.baseUrl)
          // Our biller code (e.g. "IKEDC") must map to Nomba's own disco
          // id (e.g. "ikeja") from their live catalog - never guessed.
          const disco = discoMap.get(normalizeName(req.networkOrBiller))
          if (!disco) {
            return { success: false, message: `Nomba doesn't support "${req.networkOrBiller}" for electricity. Supported discos: ${Array.from(new Set(discoMap.values())).join(", ")}.` }
          }
          body = {
            disco,
            merchantTxRef: req.internalReference,
            payerName: req.recipientName ?? "ZamoraxPay Customer",
            amount: req.amountKobo / 100, // NAIRA
            customerId: req.recipient, // meter number
            meterType: req.meterType === "postpaid" ? "postpaid" : "prepaid",
          }
          break
        }
        case "betting": {
          const providerMap = await fetchBettingProviderMap(auth.headers, auth.baseUrl)
          const bettingProvider = providerMap.get(normalizeName(req.networkOrBiller))
          if (!bettingProvider) {
            return { success: false, message: `Nomba doesn't support "${req.networkOrBiller}" for betting. Supported: ${Array.from(new Set(providerMap.values())).join(", ")}.` }
          }
          body = {
            bettingProvider,
            merchantTxRef: req.internalReference,
            payerName: req.recipientName ?? "ZamoraxPay Customer",
            amount: req.amountKobo / 100, // NAIRA
            customerId: req.recipient, // betting platform user id
            ...(req.contactPhone ? { phoneNumber: req.contactPhone } : {}),
          }
          break
        }
        default:
          // exam_pin / epin / international_topup never reach here (they
          // are not in supportsServices) - this is a defensive guard, not
          // a supported path.
          return { success: false, message: `Nomba does not support service type: ${req.serviceType}` }
      }

      // Nomba's requery (checkStatusImpl) accepts merchantTxRef - the
      // idempotency key sent in EVERY v2 bill body - so every ambiguous
      // path below requeries with req.internalReference before
      // concluding anything.
      let res: Response
      try {
        res = await fetchWithRetry(
          `${auth.baseUrl}/v2/bill/${V2_BILL_PATH[req.serviceType]}`,
          {
            method: "POST",
            headers: auth.headers,
            body: JSON.stringify(body),
          },
          { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
        )
      } catch (err) {
        // Timeout / connection reset / unknown transport error: the
        // request may still have been received and processed. NEVER
        // success:false here - that is what caused double fulfillment.
        if (!isPreSendNetworkError(err)) {
          return unconfirmedPurchaseResult("Nomba", req.internalReference, err instanceof Error ? err.message : "transport error")
        }
        throw err // DNS / refused / TLS handshake: nothing was sent, safe to fail over
      }

      const json = (await res.json().catch(() => null)) as any
      const data = json?.data

      // Ambiguous outcomes (unparseable body, 5xx/408, or a body missing
      // Nomba's data.status envelope) requery first: reporting failure
      // here let the router fall back to a second provider while Nomba
      // ALSO delivered (the double-delivery bug).
      const unparseable = json === null
      const malformed = !unparseable && (!data || data.status === undefined)
      if (unparseable || isAmbiguousHttpStatus(res) || malformed) {
        return await resolveSentOutcomeByRequery(
          "Nomba",
          () => checkStatusImpl(req.internalReference, credentials),
          req.internalReference,
        )
      }

      // Rejected outright with a parseable Nomba error envelope on a 4xx:
      // no debit happened (or it was refused before acceptance) - the
      // router may safely try the next provider.
      if (!res.ok) {
        return {
          success: false,
          message: json?.description ?? json?.message ?? `Nomba purchase failed (HTTP ${res.status})`,
          raw: json,
        }
      }

      const mapped = mapNombaStatus(data.status)
      if (mapped === "failed") {
        // PAYMENT_FAILED = debit failed (Nomba may retry); REFUND =
        // funds returned to the merchant wallet. Either way Nomba did
        // not deliver and we must not mark the order successful.
        return {
          success: false,
          message: data.gatewayMessage ?? json?.description ?? `Nomba reported ${data.status}`,
          raw: json,
        }
      }

      // Accepted. Only SUCCESS is a confirmed final delivery;
      // PENDING_BILLING (HTTP 201) or an undocumented status must go
      // through the pending-order path, never straight to "delivered".
      return {
        success: true,
        isPending: mapped === "pending",
        providerReference: String(data.id ?? req.internalReference),
        message: json?.description ?? "Purchase successful via Nomba",
        deliveredData: req.serviceType === "electricity" ? extractElectricityDeliveredData(json) : undefined,
        raw: json,
      }
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : "Nomba request failed" }
    }
  },

  /**
   * Requery by reference - see checkStatusImpl above for the full
   * lookup/retry logic and the "pending, never failed on uncertainty"
   * contract.
   */
  async checkStatus(providerReference: string, credentials: VtuProviderCredentials): Promise<VtuStatusResult> {
    return checkStatusImpl(providerReference, credentials)
  },
}
