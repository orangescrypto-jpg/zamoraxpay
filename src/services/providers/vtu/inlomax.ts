// src/services/providers/vtu/inlomax.ts
// Inlomax VTU adapter — implements IVtuProviderAdapter.
//
// Docs: https://inlomax.com/docs/
// Live base: https://inlomax.com/api
// Sandbox base: https://inlomax.com/sandbox
// Auth: Authorization: Token <API key>
// Response envelope: { status: "success"|"processing"|"failed", message, data: {...} }
// Endpoints (all POST):
//   /api/airtime     { serviceID, amount, mobileNumber, request-id }
//   /api/data        { serviceID, mobileNumber, request-id }          (serviceID = data plan id)
//   /api/subcable     -> actually /api/validatecable & /api/subcable, see cable.ts style below
//   /api/validatecable { serviceID, iucNum }
//   /api/subcable       { serviceID, iucNum, request-id }
//   /api/validatemeter  { serviceID, meterNum, meterType (1|2) }
//   /api/payelectric    { serviceID, meterNum, meterType (1|2), amount, request-id }
//   /api/education       { serviceID, quantity, request-id }
//   POST /api/transaction { reference } — status lookup by our own reference
// Note: unlike Pairgate, Inlomax's status lookup takes the *reference we
// sent* (request-id becomes their reference, echoed back as data.reference),
// not a provider-specific transaction id — see checkStatus below.
// serviceID is Inlomax's single dial for "which network/biller/plan" —
// see https://inlomax.com/pricing for the serviceID list; we pass
// req.planCode through for data (data plans are keyed by serviceID) and
// req.networkOrBiller for airtime/cable/electricity/exam_pin.

import { fetchWithRetry } from "@/lib/fetch-with-retry"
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
} from "@/src/services/providers/vtu/types"

// Confirmed live: Inlomax's airtime endpoint rejects the plain
// network slug ("mtn", "glo", ...) as serviceID with "Service ID is
// incorrect" — airtime needs Inlomax's own per-network serviceID,
// same as data/cable plans do, just without a price catalog attached
// to it. That map is synced from Inlomax's own /services response
// (see syncInlomaxPlans in providerPlanSync.ts) into this provider's
// credentials_json under airtimeServiceIds, so it's passed straight
// through `credentials` to the adapter rather than hardcoded here.
// Returns null when no synced mapping exists for this network. Inlomax
// confirmed live REJECTS the plain network slug ("mtn", "glo", ...) as
// serviceID with "Service ID is incorrect" — every time — so calling
// them without a mapping only burns a provider round trip and leaves a
// cryptic provider error in the audit trail. The adapter therefore
// fails fast with an actionable "run the sync" message instead (same
// convention as mySubwallet's unmapped data/cable/electricity errors).
function resolveAirtimeServiceId(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): string | null {
  const raw = credentials.airtimeServiceIds
  if (raw) {
    try {
      const map = JSON.parse(raw) as Record<string, string>
      const mapped = map[req.networkOrBiller.toLowerCase()]
      if (mapped) return mapped
    } catch {
      // Malformed credentials value — treated the same as "not synced".
    }
  }
  // No sync has run yet, or this network is missing from the synced map.
  return null
}

// Inlomax identifies each disco by number (https://inlomax.com/pricing), while
// the Electricity page sends our short codes.
const DISCO_SERVICE_ID: Record<string, string> = {
  IKEDC: "1",
  EKEDC: "2",
  KEDCO: "3",
  PHEDC: "4",
  IBEDC: "6",
  AEDC: "8",
}

function resolveServiceId(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): string {
  // Data and cable plans are selected by planCode (the Inlomax serviceID
  // for that specific plan); electricity/exam_pin are selected by
  // network/biller (networkOrBiller carries the serviceID for those).
  // Airtime has its own synced serviceID map — see
  // resolveAirtimeServiceId above.
  if (req.serviceType === "data" || req.serviceType === "cable") {
    return req.planCode || req.networkOrBiller
  }
  if (req.serviceType === "airtime") {
    // purchase() guards this with the actionable "run the sync" message
    // before buildPurchaseBody is ever reached; the raw-slug fallback
    // here is a defensive default that keeps the type a plain string.
    return resolveAirtimeServiceId(req, credentials) ?? req.networkOrBiller
  }
  if (req.serviceType === "electricity") {
    return DISCO_SERVICE_ID[req.networkOrBiller.toUpperCase()] ?? req.networkOrBiller
  }
  return req.networkOrBiller
}

function buildPurchaseBody(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): Record<string, unknown> {
  switch (req.serviceType) {
    case "airtime":
      return {
        serviceID: resolveServiceId(req, credentials),
        amount: req.amountKobo / 100,
        mobileNumber: req.recipient,
        "request-id": req.internalReference,
      }
    case "data":
      return {
        serviceID: resolveServiceId(req, credentials),
        mobileNumber: req.recipient,
        "request-id": req.internalReference,
      }
    case "cable":
      return {
        serviceID: resolveServiceId(req, credentials),
        iucNum: req.recipient,
        "request-id": req.internalReference,
      }
    case "electricity":
      return {
        serviceID: resolveServiceId(req, credentials),
        meterNum: req.recipient,
        meterType: req.meterType === "postpaid" ? 2 : 1,
        amount: req.amountKobo / 100,
        "request-id": req.internalReference,
      }
    case "exam_pin":
      return {
        serviceID: resolveServiceId(req, credentials),
        quantity: req.quantity && req.quantity > 0 ? req.quantity : 1,
        "request-id": req.internalReference,
      }
    default:
      return { "request-id": req.internalReference }
  }
}

const PURCHASE_ENDPOINT: Record<string, string> = {
  airtime: "/airtime",
  data: "/data",
  cable: "/subcable",
  electricity: "/payelectric",
  exam_pin: "/education",
}

// Explicit provider-side failure values for requeries. Anything
// unrecognized maps to "pending" (inconclusive), never "failed": the
// reconcile cron refunds on "failed", and an unknown status string or an
// unreachable requery is not evidence the customer's order failed.
const INLOMAX_EXPLICIT_FAILURE = /(fail|revers|cancel|refund)/

// Shared by checkStatus and the ambiguous paths inside purchase(): the
// status lookup takes the *reference we sent* (request-id becomes their
// reference, echoed back as data.reference) - see the file header.
async function checkStatusImpl(providerReference: string, credentials: VtuProviderCredentials): Promise<VtuStatusResult> {
  const testMode = credentials.testMode === "true" || credentials.testMode === "1"
  const baseUrl =
    credentials.baseUrl ||
    process.env.INLOMAX_BASE_URL ||
    (testMode ? "https://inlomax.com/sandbox" : "https://inlomax.com/api")
  const apiKey = credentials.apiKey || process.env.INLOMAX_API_KEY

  if (!apiKey) {
    // Not configured means never answerable, not "the order failed" -
    // "failed" here would make the reconcile cron refund an unverified
    // order, so it stays pending for an admin to resolve.
    return { status: "pending", message: "Inlomax API key not configured; requery blocked" }
  }

  try {
    const res = await fetchWithRetry(
      `${baseUrl}/transaction`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Token ${apiKey}`,
        },
        body: JSON.stringify({ reference: providerReference }),
      },
      { retries: 2, timeoutMs: 10_000 },
    )
    let json: any
    try {
      json = (await res.json()) as any
    } catch {
      // Non-JSON answer: UNKNOWN, not failed - keep the order parked and
      // let the cron retry, so we never refund an order that may actually
      // have been delivered.
      return { status: "pending", message: "Inlomax requery could not be read; will retry", raw: undefined }
    }
    const raw = json?.data?.status ?? json?.status
    const rawText = raw == null ? "" : String(raw).toLowerCase()
    const status =
      rawText === "success"
        ? "success"
        : rawText === "processing" || rawText === "pending"
          ? "pending"
          : INLOMAX_EXPLICIT_FAILURE.test(rawText)
            ? "failed"
            : "pending" // unrecognized status: inconclusive, not failed
    return { status, message: json?.message ?? "", raw: json }
  } catch (err) {
    // Timeout / connection error while requerying: UNKNOWN, not failed.
    // Never interpret "could not ask" as "failed".
    return {
      status: "pending",
      message: err instanceof Error ? `Inlomax requery unreachable: ${err.message}` : "Inlomax requery unreachable; will retry",
    }
  }
}

export const inlomaxAdapter: IVtuProviderAdapter = {
  key: "inlomax",
  label: "Inlomax",
  supportsServices: ["airtime", "data", "cable", "electricity", "exam_pin"],

  async purchase(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): Promise<VtuPurchaseResult> {
    const testMode = credentials.testMode === "true" || credentials.testMode === "1"
    const baseUrl =
      credentials.baseUrl ||
      process.env.INLOMAX_BASE_URL ||
      (testMode ? "https://inlomax.com/sandbox" : "https://inlomax.com/api")
    const apiKey = credentials.apiKey || process.env.INLOMAX_API_KEY
    const endpoint = PURCHASE_ENDPOINT[req.serviceType]

    if (!apiKey) {
      return { success: false, message: "Inlomax API key not configured" }
    }
    if (!endpoint) {
      return { success: false, message: `Inlomax does not support service type: ${req.serviceType}` }
    }

    // Airtime needs Inlomax's own per-network serviceID (synced into
    // credentials.airtimeServiceIds by syncInlomaxPlans — see the
    // resolver above). Without the sync the plain network slug is a
    // GUARANTEED "Service ID is incorrect" rejection, so fail fast with
    // the actionable admin message instead of wasting the provider call.
    if (req.serviceType === "airtime" && resolveAirtimeServiceId(req, credentials) == null) {
      return {
        success: false,
        message:
          "Inlomax airtime service IDs are not synced yet. An admin should run Sync from Inlomax in the Provider Plans admin, then retry.",
      }
    }

    // Every endpoint sends our "request-id" (req.internalReference), and
    // the status lookup POST /api/transaction takes that same reference
    // back - so every ambiguous path below requeries with
    // req.internalReference before concluding anything.
    try {
      const body = JSON.stringify(buildPurchaseBody(req, credentials))
      let res: Response
      try {
        res = await fetchWithRetry(
          `${baseUrl}${endpoint}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Token ${apiKey}`,
            },
            body,
          },
          { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
        )
      } catch (err) {
        // Timeout / connection reset / unknown transport error: the
        // request may still have been received and processed. NEVER
        // success:false here - that is what caused double fulfillment.
        if (!isPreSendNetworkError(err)) {
          return unconfirmedPurchaseResult("Inlomax", req.internalReference, err instanceof Error ? err.message : "transport error")
        }
        throw err // DNS / refused / TLS handshake: nothing was sent, safe to fail over
      }

      let json: any
      try {
        json = (await res.json()) as any
      } catch (err) {
        // The response arrived but is unreadable (HTML gateway page,
        // truncated body): the provider may already have processed the
        // purchase. NEVER success:false here either.
        return unconfirmedPurchaseResult("Inlomax", req.internalReference, err instanceof Error ? err.message : "unreadable response")
      }

      const data = json?.data
      const status = json?.status as string | undefined
      const ok = res.ok && status === "success"
      const isPending = res.ok && status === "processing"

      if (ok || isPending) {
        const deliveredData =
          req.serviceType === "exam_pin" && Array.isArray(data?.pins)
            ? { pins: data.pins.map((p: any) => ({ pin: String(p.pin).trim(), serialNumber: p.serialNo ?? p.serialNumber })) }
            : req.serviceType === "electricity" && data?.token
              ? { token: String(data.token), units: data.units }
              : undefined

        return {
          success: true,
          isPending,
          providerReference: data?.reference ?? req.internalReference,
          message: json?.message ?? "Purchase successful via Inlomax",
          deliveredData,
          raw: json,
        }
      }

      // Not an explicit acceptance. An ambiguous outcome (5xx/408, or a
      // body that reads accepted-but-processing rather than an explicit
      // rejection) must NOT be reported as a clean failure: requery by
      // the reference we sent, and park as pending when that is
      // inconclusive. Parseable, explicit rejections (4xx / status
      // "failed" with a message) still fall through to success:false so
      // the router keeps falling back - including the not-eligible
      // wording its classifier matches on.
      const reference = data?.reference ?? req.internalReference
      if (isAmbiguousHttpStatus(res) || /(processing|pending)/i.test(String(json?.message ?? ""))) {
        return await resolveSentOutcomeByRequery(
          "Inlomax",
          () => checkStatusImpl(String(reference), credentials),
          String(reference),
        )
      }

      return {
        success: false,
        message: json?.message ?? "Inlomax returned a failing status",
        raw: json,
      }
    } catch (err) {
      // Only failures thrown BEFORE the request was sent reach here
      // (config/build errors, DNS, connection refused, TLS handshake).
      return {
        success: false,
        message: err instanceof Error ? err.message : "Inlomax request failed",
      }
    }
  },

  async checkStatus(providerReference: string, credentials: VtuProviderCredentials): Promise<VtuStatusResult> {
    return checkStatusImpl(providerReference, credentials)
  },
}
