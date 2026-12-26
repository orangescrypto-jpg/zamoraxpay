// src/services/providers/vtu/mysubwallet.ts
// src/services/providers/vtu/mysubwallet.ts
// mySubwallet VTU adapter - implements IVtuProviderAdapter.
//
// Docs: https://docs.mysubwallet.ng (llms.txt index; append .md to any page)
// Live base: https://api.mysubwallet.ng
// Sandbox base: https://sandbox.mysubwallet.ng (keys start sk_test_; add
//   "sandbox_status": "fail" to a sandbox request body to simulate a failure)
// Auth: header `Authorization: Token <apiKey>`. The key is obtained ONCE by
//   POST /api/user with HTTP Basic (username:password) -> { AccessToken };
//   store only that token as credentials.apiKey.
// Envelope: EVERY response carries `status: "success" | "fail" | "pending"`
//   plus `message`. Branch on status, not the HTTP code (401 = bad token,
//   402 = insufficient wallet balance on their side).
// Idempotency: `request-id` is idempotent - a duplicate returns the ORIGINAL
//   result and does not charge again. So retrying purchases that carry a
//   request-id is SAFE (retryUnsafe true, retries 2). We always send our
//   internalReference (ZPORD-<orderId>) as request-id. A pending purchase is
//   NEVER resent - requery is used instead (see checkStatus).
// NOTE (eSIM): the eSIM buy/topup endpoints have NO request-id field, so they
//   are NOT idempotent - they are deliberately NOT routed through this adapter
//   (see src/services/esimService.ts, which calls the provider once and never
//   auto-retries).
//
// Verified response shapes (live OpenAPI + docs pages, December 2026):
//   POST /api/topup  { network:int, phone:"23470...", plan_type:"VTU"|"SNS",
//                      amount:int Naira, bypass:false, request-id }
//                    -> { network, amount, status, message, newbal }
//   POST /api/data   { network:int, phone, data_plan:int, bypass:false, request-id }
//                    -> { network, request-id, amount, dataplan, status, message, newbal }
//   POST /api/cable  { cable:int, cable_plan:int, iuc, bypass:0|1, request-id }
//   POST /api/bill   { disco:int, meter_type:"prepaid"|"postpaid", meter_number,
//                      amount:int, request-id } -> token at TOP level
//   POST /api/exam   { exam:int, quantity:int, request-id } -> pins:[{pin, serial}]
//   POST /api/fund/betting { betting_id, customer_id, amount:number, request-id }
//   GET  /api/requery/{request-id} -> data.transaction_status = success|process|failed
//   GET  /api/balance -> { status, balance, bonus_balance, airtime_to_cash_balance, currency }
//   GET  /api/cable/cable-validation?cable=&iuc= -> { status, name }
//   GET  /api/bill/bill-validation?disco=&meter_number=&meter_type=
//                    -> { status, customer_name, customer_address, meter_number }
//   POST /api/verifybetting { betting_id, customer_id }
//                    -> { status: true (BOOLEAN here), data:{ customer_name, customer_id } }
// Networks: 1 MTN, 2 Airtel, 3 Glo, 4 9mobile.

import { fetchWithRetry } from "@/lib/fetch-with-retry"
import { readJsonOrThrow } from "@/src/services/providers/vtu/safeJson"
import {
  isAmbiguousHttpStatus,
  isPreSendNetworkError,
  resolveSentOutcomeByRequery,
} from "@/src/services/providers/vtu/ambiguousSend"
import type {
  IVtuProviderAdapter,
  VtuPurchaseRequest,
  VtuPurchaseResult,
  VtuStatusResult,
  VtuProviderCredentials,
  VtuDeliveredData,
} from "@/src/services/providers/vtu/types"

// Mobile network IDs (mySubwallet's own dial). Keyed lowercase against
// req.networkOrBiller as sent by the checkout pages ("MTN", "Glo", ...).
const NETWORK_IDS: Record<string, number> = {
  mtn: 1,
  airtel: 2,
  glo: 3,
  "9mobile": 4,
  etisalat: 4, // historical alias some callers still send
}

export function mySubwalletNetworkId(networkOrBiller: string): number | undefined {
  return NETWORK_IDS[String(networkOrBiller ?? "").trim().toLowerCase()]
}

// Phone must reach mySubwallet in the LOCAL 11-digit "0XXXXXXXXXX" format.
// (Their docs/OpenAPI examples show "234XXXXXXXXXX", but the live /api/topup
// and /api/data endpoints currently reject that with "The phone must be 11
// digits" - confirmed against production, December 2026. So we normalize to
// the local 0-prefixed shape here instead, regardless of what the docs say.
// Accepts 0-prefixed local, +234/234 international, or a bare 10-digit
// subscriber number, and always returns the 11-digit local form.)
export function toMySubwalletPhone(raw: string): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "")
  if (digits.startsWith("234") && digits.length === 13) return `0${digits.slice(3)}`
  if (digits.startsWith("0") && digits.length === 11) return digits
  if (digits.length === 10 && /^[789]/.test(digits)) return `0${digits}`
  return null
}

// Our short disco codes ("IKEDC", "EKEDC", ...) -> mySubwallet's disco
// plan_id, synced from their GET /api/discos catalog into
// credentials.discoIds (see syncMySubwalletPlans). Keyword matching against
// disco_name happens in providerPlanSync.ts; nothing is hardcoded here
// because their numeric IDs are account-independent but could change.
function resolveDiscoId(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): number | null {
  const raw = credentials.discoIds
  if (!raw) return null
  try {
    const map = JSON.parse(raw) as Record<string, string | number>
    const mapped = map[String(req.networkOrBiller).toUpperCase()]
    const parsed = mapped != null ? Number(mapped) : NaN
    return Number.isFinite(parsed) ? parsed : null
  } catch {
    return null
  }
}

// Biller name ("DSTV", "GOtv", "StarTimes", "Showmax") -> mySubwallet's
// cable provider id, synced from GET /api/cable-providers into
// credentials.cableProviderIds. Keyed by a lowercase letters+digits
// normalization where "startime" and "startimes" collapse to the same key
// (their API returns "STARTIME", our pages say "StarTimes").
function normalizeCableKey(name: string): string {
  const lower = String(name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")
  return lower === "startimes" || lower === "startime" ? "startime" : lower
}

function resolveCableProviderId(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): number | null {
  const raw = credentials.cableProviderIds
  if (!raw) return null
  try {
    const map = JSON.parse(raw) as Record<string, string | number>
    const mapped = map[normalizeCableKey(req.networkOrBiller)]
    const parsed = mapped != null ? Number(mapped) : NaN
    return Number.isFinite(parsed) ? parsed : null
  } catch {
    return null
  }
}

// Betting biller display name ("Bet9ja", "MSport", ...) -> mySubwallet's
// betting_id, synced from GET /api/betting-billers into
// credentials.bettingBillerIds. Exported for vtuRouter.ts's betting
// platform-aware candidate skip (same function the adapter and the
// /api/verify/betting flow use).
export function resolveBettingId(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): string | null {
  const raw = credentials.bettingBillerIds
  if (!raw) return null
  try {
    const map = JSON.parse(raw) as Record<string, string | number>
    const key = String(req.networkOrBiller ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "")
    // Try the exact lowercase-compressed key first, then any stored key whose
    // compressed form matches (sync stores keys under their display names).
    if (map[key] != null) return String(map[key])
    for (const [storedName, id] of Object.entries(map)) {
      if (storedName.toLowerCase().replace(/[^a-z0-9]/g, "") === key) return String(id)
    }
    return null
  } catch {
    return null
  }
}

interface ResolvedConfig {
  baseUrl: string
  apiKey: string
  isSandbox: boolean
}

// Exported so the bulk SMS / eSIM / airtime-to-cash services (which talk to
// the same provider but are NOT part of the IVtuProviderAdapter contract)
// resolve credentials identically: credentials.win -> env fallback ->
// testMode picks the sandbox host.
export function resolveMySubwalletConfig(credentials: VtuProviderCredentials): ResolvedConfig | null {
  return resolveConfig(credentials, "MYSUBWALLET_API_KEY", "MYSUBWALLET_BASE_URL")
}

function resolveConfig(credentials: VtuProviderCredentials, envKey: string, envBase: string): ResolvedConfig | null {
  const testMode = credentials.testMode === "true" || credentials.testMode === "1"
  const apiKey = credentials.apiKey || process.env[envKey]
  if (!apiKey) return null
  const envBaseUrl = process.env[envBase]
  const baseUrl =
    credentials.baseUrl ||
    envBaseUrl ||
    (testMode ? "https://sandbox.mysubwallet.ng" : "https://api.mysubwallet.ng")
  const isSandbox = /sandbox\./i.test(baseUrl) || apiKey.startsWith("sk_test_")
  return { baseUrl, apiKey, isSandbox }
}

function headers(apiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Token ${apiKey}`,
  }
}

// purchase bodies per service. All POST JSON; every body carries request-id =
// our internalReference (idempotency). bypass is false/0 so mySubwallet
// validates smartcard/IUC inline at purchase time too (belt and braces on top
// of the checkout verification flow).
function buildPurchaseBody(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): { body: Record<string, unknown> } | { error: string } {
  const requestId = req.internalReference
  switch (req.serviceType) {
    case "airtime": {
      const network = mySubwalletNetworkId(req.networkOrBiller)
      if (!network) return { error: `mySubwallet: unknown network "${req.networkOrBiller}"` }
      const phone = toMySubwalletPhone(req.recipient)
      if (!phone) return { error: "That phone number is not a valid Nigerian number" }
      const amount = Math.round(req.amountKobo / 100)
      if (!Number.isFinite(amount) || amount <= 0) return { error: "Airtime amount must be at least 1 naira" }
      return { body: { network, phone, plan_type: "VTU", amount, bypass: false, "request-id": requestId } }
    }
    case "data": {
      const network = mySubwalletNetworkId(req.networkOrBiller)
      if (!network) return { error: `mySubwallet: unknown network "${req.networkOrBiller}"` }
      const phone = toMySubwalletPhone(req.recipient)
      if (!phone) return { error: "That phone number is not a valid Nigerian number" }
      const dataPlan = Number(req.planCode)
      if (!Number.isFinite(dataPlan)) return { error: "Data plan is not mapped for mySubwallet. Run the plan sync first." }
      return { body: { network, phone, data_plan: dataPlan, bypass: false, "request-id": requestId } }
    }
    case "cable": {
      const cable = resolveCableProviderId(req, credentials)
      if (cable == null) {
        return {
          error: "Cable provider is not synced for mySubwallet yet. An admin should run Sync from mySubwallet to load provider IDs.",
        }
      }
      const cablePlan = Number(req.planCode)
      if (!Number.isFinite(cablePlan)) return { error: "Cable package is not mapped for mySubwallet. Run the plan sync first." }
      return { body: { cable, cable_plan: cablePlan, iuc: String(req.recipient).trim(), bypass: 0, "request-id": requestId } }
    }
    case "electricity": {
      const disco = resolveDiscoId(req, credentials)
      if (disco == null) {
        return {
          error: "Electricity provider (disco) is not synced for mySubwallet yet. An admin should run Sync from mySubwallet to load disco IDs.",
        }
      }
      const meterType = req.meterType ?? (req.planCode === "postpaid" ? "postpaid" : "prepaid")
      const amount = Math.round(req.amountKobo / 100)
      if (!Number.isFinite(amount) || amount <= 0) return { error: "Electricity amount must be at least 1 naira" }
      return {
        body: { disco, meter_type: meterType, meter_number: String(req.recipient).trim(), amount, "request-id": requestId },
      }
    }
    case "exam_pin": {
      // The router overrides networkOrBiller with the mapped plan id for
      // providers in EXAM_PIN_NETWORK_OVERRIDE_PROVIDERS (mysubwallet is now
      // one of them), so req.networkOrBiller here IS mySubwallet's exam id.
      const exam = Number(req.networkOrBiller)
      if (!Number.isFinite(exam)) return { error: "Exam body is not mapped for mySubwallet. Run the plan sync first." }
      const quantity = req.quantity && req.quantity > 0 ? req.quantity : 1
      return { body: { exam, quantity, "request-id": requestId } }
    }
    case "betting": {
      const bettingId = resolveBettingId(req, credentials)
      if (bettingId == null) {
        return {
          error: `mySubwallet does not offer ${req.networkOrBiller} (or the betting billers have not been synced yet). An admin should run Sync from mySubwallet.`,
        }
      }
      const amount = Math.round(req.amountKobo / 100)
      if (!Number.isFinite(amount) || amount <= 0) return { error: "Betting amount must be at least 1 naira" }
      return { body: { betting_id: bettingId, customer_id: String(req.recipient).trim(), amount, "request-id": requestId } }
    }
    default:
      return { error: `mySubwallet does not support service type: ${req.serviceType}` }
  }
}

const PURCHASE_ENDPOINT: Record<string, string> = {
  airtime: "/api/topup",
  data: "/api/data",
  cable: "/api/cable",
  electricity: "/api/bill",
  exam_pin: "/api/exam",
  betting: "/api/fund/betting",
}

// Exam pin delivery: their field is "serial"; ours is serialNumber.
function extractExamPins(json: any): VtuDeliveredData | undefined {
  const pins = json?.pins
  if (!Array.isArray(pins) || pins.length === 0) return undefined
  return {
    pins: pins.map((p: any) => ({
      pin: String(p?.pin ?? "").trim(),
      serialNumber: p?.serial != null ? String(p.serial) : p?.serialNumber != null ? String(p.serialNumber) : undefined,
    })),
  }
}

// Electricity token rides at the TOP level of the purchase response.
function extractElectricityToken(req: VtuPurchaseRequest, json: any): VtuDeliveredData | undefined {
  if (req.serviceType !== "electricity" || !json?.token) return undefined
  return { token: String(json.token) }
}

// Module-level so purchase()'s ambiguous paths can requery through the
// same logic (GET /api/requery/{request-id} is keyed by the request-id we
// send in every purchase body, so req.internalReference always works).
async function checkStatusImpl(providerReference: string, credentials: VtuProviderCredentials): Promise<VtuStatusResult> {
  const config = resolveConfig(credentials, "MYSUBWALLET_API_KEY", "MYSUBWALLET_BASE_URL")
  if (!config) return { status: "pending", message: "mySubwallet API key not configured; requery blocked" }

  try {
    const res = await fetchWithRetry(
      `${config.baseUrl}/api/requery/${encodeURIComponent(providerReference)}`,
      { method: "GET", headers: headers(config.apiKey) },
      { retries: 2, timeoutMs: 15_000 },
    )

    let json: any
    try {
      json = await readJsonOrThrow(res, "mySubwallet")
    } catch {
      // Network-level or non-JSON answer: UNKNOWN, not failed. Returning
      // "pending" keeps the order parked and the cron retrying, so we never
      // refund an order that may actually have been delivered.
      return { status: "pending", message: "mySubwallet requery could not be read; will retry", raw: undefined }
    }

    const envelopeStatus = String(json?.status ?? "").toLowerCase()

    // 404 {status: "fail"} means "not found on our account" - a definite
    // failed for our purposes.
    if (envelopeStatus === "fail") {
      return { status: "failed", message: json?.message ?? "Transaction not found on mySubwallet", raw: json }
    }

    const rawTx = String(json?.data?.transaction_status ?? "").toLowerCase()
    // Their documented values are success | process | failed; "pending" is
    // accepted defensively in case the docs revision drifts.
    const status =
      rawTx === "success" ? "success" : rawTx === "failed" ? "failed" : rawTx === "process" || rawTx === "pending" ? "pending" : "pending"

    return { status, message: json?.data?.message ?? json?.message ?? "", raw: json }
  } catch {
    // Timeout / connection error: UNKNOWN. Same contract as above - never
    // interpret "could not ask" as "failed".
    return { status: "pending", message: "mySubwallet requery is unreachable; will retry" }
  }
}

export const mysubwalletAdapter: IVtuProviderAdapter = {
  key: "mysubwallet",
  label: "mySubwallet",
  supportsServices: ["airtime", "data", "cable", "electricity", "exam_pin", "betting"],

  async purchase(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): Promise<VtuPurchaseResult> {
    const config = resolveConfig(credentials, "MYSUBWALLET_API_KEY", "MYSUBWALLET_BASE_URL")
    if (!config) return { success: false, message: "mySubwallet API key not configured" }
    const endpoint = PURCHASE_ENDPOINT[req.serviceType]
    if (!endpoint) return { success: false, message: `mySubwallet does not support service type: ${req.serviceType}` }

    const built = buildPurchaseBody(req, credentials)
    if ("error" in built) return { success: false, message: built.error }
    // Sandbox simulation hook: mySubwallet's sandbox accepts
    // "sandbox_status": "fail" on any request to force a simulated failure
    // (their documented testing affordance), and defaults to success
    // otherwise. credentials.sandboxStatus lets an admin flip that from the
    // Providers page without a code change.
    if (config.isSandbox) {
      built.body["sandbox_status"] = credentials.sandboxStatus === "fail" ? "fail" : "success"
    }

    try {
      // request-id is idempotent on mySubwallet's side, so retrying a POST
      // that carries it can never double-charge: retryUnsafe true, retries 2.
      const res = await fetchWithRetry(
        `${config.baseUrl}${endpoint}`,
        { method: "POST", headers: headers(config.apiKey), body: JSON.stringify(built.body) },
        { retries: 2, timeoutMs: 20_000, retryUnsafe: true },
      )

      let json: any
      try {
        json = await readJsonOrThrow(res, "mySubwallet")
      } catch {
        // Non-JSON (HTML error page, gateway timeout): the request was
        // SENT and the gateway answered - the order may have been created
        // and delivered even though we cannot read the reply. Requery by
        // the idempotent request-id we sent instead of reporting a clean
        // failure: reporting failure here let the router fall back to a
        // second provider while mySubwallet ALSO delivered (the
        // double-delivery bug). Note that request-id idempotency only
        // protects against re-sending to mySubwallet itself, never
        // against a DIFFERENT provider fulfilling the same order.
        return resolveSentOutcomeByRequery(
          "mySubwallet",
          () => checkStatusImpl(req.internalReference, credentials),
          req.internalReference,
        )
      }

      const status = String(json?.status ?? "").toLowerCase()

      if (status === "success") {
        return {
          success: true,
          providerReference: req.internalReference,
          message: json?.message ?? "Purchase successful via mySubwallet",
          deliveredData: extractExamPins(json) ?? extractElectricityToken(req, json),
          raw: json,
        }
      }

      if (status === "pending") {
        return {
          success: true,
          isPending: true,
          providerReference: req.internalReference,
          message: json?.message ?? "mySubwallet accepted the order and is processing it",
          raw: json,
        }
      }

      // An explicit "fail" envelope on a non-ambiguous HTTP status is a
      // definite rejection: safe for the router to fall back. Anything
      // else (5xx/408, or a body whose status we cannot interpret) may
      // still have been processed: requery, park as pending if the
      // requery is inconclusive.
      if (status !== "fail" || isAmbiguousHttpStatus(res)) {
        return resolveSentOutcomeByRequery(
          "mySubwallet",
          () => checkStatusImpl(req.internalReference, credentials),
          req.internalReference,
        )
      }

      return {
        success: false,
        message: json?.message ?? "mySubwallet returned a failing status",
        raw: json,
      }
    } catch (err) {
      // fetchWithRetry itself threw. With retryUnsafe:true it has already
      // retried the idempotent POST twice - so by the time we get here the
      // request has very likely reached mySubwallet at least once. Only
      // provably pre-send errors (DNS, connection refused, TLS handshake)
      // are safe to fail over; everything else requeries first.
      if (!isPreSendNetworkError(err)) {
        return resolveSentOutcomeByRequery(
          "mySubwallet",
          () => checkStatusImpl(req.internalReference, credentials),
          req.internalReference,
        )
      }
      return { success: false, message: err instanceof Error ? err.message : "mySubwallet request failed" }
    }
  },

  async checkStatus(providerReference: string, credentials: VtuProviderCredentials): Promise<VtuStatusResult> {
    return checkStatusImpl(providerReference, credentials)
  },
}

// ── Verification helpers (Phase 5) ─────────────────────────────────────
// Used by our authenticated /api/verify/* routes so the checkout pages can
// show the customer's real name before the PIN step. These are exported from
// the adapter module because they need the exact same credential resolution.
// They throw Error with a user-safe message; callers surface it directly.

export interface SmartcardVerification {
  name: string
}

export async function verifySmartcard(
  biller: string,
  iuc: string,
  credentials: VtuProviderCredentials,
): Promise<SmartcardVerification> {
  const config = resolveConfig(credentials, "MYSUBWALLET_API_KEY", "MYSUBWALLET_BASE_URL")
  if (!config) throw new Error("mySubwallet API key not configured")
  const cable = resolveCableProviderId(
    { serviceType: "cable", networkOrBiller: biller } as VtuPurchaseRequest,
    credentials,
  )
  if (cable == null) {
    throw new Error("Cable provider IDs are not synced for mySubwallet yet. Ask an admin to run the plan sync.")
  }
  const url = `${config.baseUrl}/api/cable/cable-validation?cable=${encodeURIComponent(String(cable))}&iuc=${encodeURIComponent(iuc.trim())}`
  const res = await fetchWithRetry(url, { method: "GET", headers: headers(config.apiKey) }, { retries: 2, timeoutMs: 15_000 })
  const json = await readJsonOrThrow(res, "mySubwallet smartcard verification")
  if (String(json?.status ?? "").toLowerCase() !== "success" || !json?.name) {
    throw new Error(json?.message ?? "This smartcard number could not be verified")
  }
  return { name: String(json.name) }
}

export interface MeterVerification {
  name: string
  address?: string
}

export async function verifyMeter(
  disco: string,
  meterNumber: string,
  meterType: "prepaid" | "postpaid",
  credentials: VtuProviderCredentials,
): Promise<MeterVerification> {
  const config = resolveConfig(credentials, "MYSUBWALLET_API_KEY", "MYSUBWALLET_BASE_URL")
  if (!config) throw new Error("mySubwallet API key not configured")
  const discoId = resolveDiscoId(
    { serviceType: "electricity", networkOrBiller: disco } as VtuPurchaseRequest,
    credentials,
  )
  if (discoId == null) {
    throw new Error("Electricity provider IDs are not synced for mySubwallet yet. Ask an admin to run the plan sync.")
  }
  const params = new URLSearchParams({
    disco: String(discoId),
    meter_number: meterNumber.trim(),
    meter_type: meterType,
  })
  const res = await fetchWithRetry(
    `${config.baseUrl}/api/bill/bill-validation?${params.toString()}`,
    { method: "GET", headers: headers(config.apiKey) },
    { retries: 2, timeoutMs: 15_000 },
  )
  const json = await readJsonOrThrow(res, "mySubwallet meter verification")
  if (String(json?.status ?? "").toLowerCase() !== "success" || !json?.customer_name) {
    throw new Error(json?.message ?? "This meter number could not be verified")
  }
  return { name: String(json.customer_name), address: json.customer_address ? String(json.customer_address) : undefined }
}

export interface BettingVerification {
  name: string
  customerId: string
}

export async function verifyBettingAccount(
  biller: string,
  customerId: string,
  credentials: VtuProviderCredentials,
): Promise<BettingVerification> {
  const config = resolveConfig(credentials, "MYSUBWALLET_API_KEY", "MYSUBWALLET_BASE_URL")
  if (!config) throw new Error("mySubwallet API key not configured")
  const bettingId = resolveBettingId(
    { serviceType: "betting", networkOrBiller: biller } as VtuPurchaseRequest,
    credentials,
  )
  if (bettingId == null) {
    throw new Error(`${biller} is not offered by mySubwallet, or betting billers have not been synced yet.`)
  }
  // NOTE: /api/verifybetting's status is a BOOLEAN (true), unlike every other
  // mySubwallet endpoint's string envelope. Checked explicitly.
  const res = await fetchWithRetry(
    `${config.baseUrl}/api/verifybetting`,
    {
      method: "POST",
      headers: headers(config.apiKey),
      body: JSON.stringify({ betting_id: bettingId, customer_id: customerId.trim() }),
    },
    { retries: 2, timeoutMs: 15_000, retryUnsafe: true },
  )
  const json = await readJsonOrThrow(res, "mySubwallet betting verification")
  if (json?.status !== true && String(json?.status).toLowerCase() !== "success") {
    throw new Error(json?.message ?? "This betting account could not be verified")
  }
  const data = json?.data
  if (!data?.customer_name) throw new Error("This betting account could not be verified")
  return { name: String(data.customer_name), customerId: String(data.customer_id ?? customerId) }
}

// Admin-facing wallet balance read (Phase 9). Returns the plain naira
// balance; throws on any failure so the admin card can show the error.
export async function fetchProviderBalance(credentials: VtuProviderCredentials): Promise<{
  balance: number
  bonusBalance: number
  airtimeToCashBalance: number
  currency: string
}> {
  const config = resolveConfig(credentials, "MYSUBWALLET_API_KEY", "MYSUBWALLET_BASE_URL")
  if (!config) throw new Error("mySubwallet API key not configured")
  const res = await fetchWithRetry(
    `${config.baseUrl}/api/balance`,
    { method: "GET", headers: headers(config.apiKey) },
    { retries: 2, timeoutMs: 15_000 },
  )
  const json = await readJsonOrThrow(res, "mySubwallet balance")
  if (String(json?.status ?? "").toLowerCase() !== "success") {
    throw new Error(json?.message ?? "Could not read the mySubwallet balance")
  }
  return {
    balance: Number(json.balance ?? 0),
    bonusBalance: Number(json.bonus_balance ?? 0),
    airtimeToCashBalance: Number(json.airtime_to_cash_balance ?? 0),
    currency: String(json.currency ?? "NGN"),
  }
}
