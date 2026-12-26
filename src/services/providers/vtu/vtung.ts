// src/services/providers/vtu/vtung.ts
// VTU.ng adapter - implements IVtuProviderAdapter.
//
// Verified against live docs: https://vtu.ng/api/
// Base: https://vtu.ng/wp-json
// Auth is NOT a static API key - it's JWT username/password login:
//   POST /jwt-auth/v1/token  { username, password } -> { token }
//   Authorization: Bearer <token> on every subsequent call
// Token expires after 7 days, but since this runs in a stateless
// serverless/Workers environment (no persistent in-memory cache
// across invocations), we just fetch a fresh token on every purchase
// call. Store the VTU.ng account's username + password in
// credentials.username / credentials.password (NOT an "apiKey" -
// there isn't one).
//
// Endpoints (base + these paths):
//   POST /api/v2/airtime      { request_id, phone, service_id, amount }
//   POST /api/v2/data         { request_id, phone, service_id, variation_id }
//   GET  /api/v2/variations/data?service_id=  (no auth)
//   POST /api/v2/tv           { request_id, customer_id, service_id, variation_id, subscription_type?, amount? }
//   GET  /api/v2/variations/tv?service_id=  (no auth)
//   POST /api/v2/electricity  { request_id, customer_id, service_id, variation_id: "prepaid"|"postpaid", amount }
//   POST /api/v2/betting      { request_id, customer_id, service_id, amount }
//   POST /api/v2/epins        { request_id, service_id, value, quantity }
//   POST /api/v2/requery      { request_id }
// service_id values differ per service type (network slug for
// airtime/data; "dstv"/"gotv"/"startimes"/"showmax" for cable;
// disco slugs like "ikeja-electric" for electricity; provider names
// like "Bet9ja" for betting - passed through as networkOrBiller).
//
// Note: VTU.ng's public API does not offer WAEC/NECO/NABTEB exam
// checker pins - so exam_pin is NOT in supportsServices below.
// It DOES offer network recharge-card ePINs (MTN/Glo/Airtel/9mobile),
// via /api/v2/epins - mapped to our own "epin" service type (distinct
// from "exam_pin"), which IS in supportsServices below:
//   service_id: network slug (mtn/airtel/glo/9mobile) - sent as
//     req.networkOrBiller.toLowerCase(), same as airtime/data.
//   value: denomination - one of 100 / 200 / 500 (VTU.ng-enforced enum)
//     - carried in req.planCode as a string, same slot exam_pin uses
//     for its pin-type. Admins configure allowed denominations via
//     pricing/provider_plan_mappings, same pattern as exam_pin.
//   quantity: 1–40 PINs per request - req.quantity, same field
//     exam_pin already uses.
// Response shape on completion carries an `epins` array:
//   [{ amount, pin, serial, instruction }, ...]
// - mapped into VtuDeliveredData.pins below the same way exam_pin
// PINs already are.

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
  VtuDeliveredData,
} from "@/src/services/providers/vtu/types"

const SERVICE_ENDPOINT: Record<string, string> = {
  airtime: "/api/v2/airtime",
  data: "/api/v2/data",
  cable: "/api/v2/tv",
  electricity: "/api/v2/electricity",
  betting: "/api/v2/betting",
  epin: "/api/v2/epins",
}

// VTU.ng only accepts these three denominations for ePINs - enforced
// here too so a bad admin-configured planCode fails fast with a clear
// message instead of a confusing provider-side invalid_value error.
const VALID_EPIN_VALUES = new Set(["100", "200", "500"])

async function getToken(baseUrl: string, credentials: VtuProviderCredentials): Promise<string | null> {  const username = credentials.username || process.env.VTUNG_USERNAME
  const password = credentials.password || process.env.VTUNG_PASSWORD
  if (!username || !password) return null

  try {
    const res = await fetchWithRetry(
      `${baseUrl}/jwt-auth/v1/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      },
      { retries: 1, timeoutMs: 10_000, retryUnsafe: false },
    )
    const json = (await res.json()) as any
    return res.ok ? json?.token ?? null : null
  } catch {
    return null
  }
}

function buildBody(req: VtuPurchaseRequest): Record<string, unknown> {
  const requestId = req.internalReference.slice(0, 50)
  switch (req.serviceType) {
    case "airtime":
      return {
        request_id: requestId,
        phone: req.recipient,
        service_id: req.networkOrBiller.toLowerCase(),
        amount: req.amountKobo / 100,
      }
    case "data":
      return {
        request_id: requestId,
        phone: req.recipient,
        service_id: req.networkOrBiller.toLowerCase(),
        variation_id: req.planCode,
      }
    case "cable":
      return {
        request_id: requestId,
        customer_id: req.recipient,
        service_id: req.networkOrBiller.toLowerCase(),
        variation_id: req.planCode,
        subscription_type: "renew",
      }
    case "electricity":
      return {
        request_id: requestId,
        customer_id: req.recipient,
        service_id: req.networkOrBiller.toLowerCase(),
        variation_id: req.meterType === "postpaid" ? "postpaid" : "prepaid",
        amount: req.amountKobo / 100,
      }
    case "betting":
      return {
        request_id: requestId,
        customer_id: req.recipient,
        service_id: req.networkOrBiller,
        amount: req.amountKobo / 100,
      }
    case "epin":
      return {
        request_id: requestId,
        service_id: req.networkOrBiller.toLowerCase(),
        value: Number(req.planCode),
        quantity: req.quantity && req.quantity > 0 ? req.quantity : 1,
      }
    default:
      return { request_id: requestId }
  }
}

// epins responses carry a `data.epins` array of
// { amount, pin, serial, instruction } once completed (null while
// still processing) - separate shape from the token/units extraction
// used for electricity, so it's its own helper rather than overloading
// extractDeliveredData above.
function extractEpinData(json: any): VtuDeliveredData | undefined {
  const epins = json?.data?.epins
  if (Array.isArray(epins) && epins.length > 0) {
    return {
      pins: epins.map((e: any) => ({
        pin: e.pin ?? e.Pin,
        serialNumber: e.serial ?? e.Serial,
      })),
    }
  }
  return undefined
}

// VTU.ng's electricity response docs aren't public enough to pin an
// exact field name, so this checks the plausible common shapes
// (mirroring the pattern used for the other adapters); if a real
// response uses something else, `raw` still has it for the admin.
function extractDeliveredData(json: any): VtuDeliveredData | undefined {
  const data = json?.data
  const token = data?.token ?? data?.meter_token ?? json?.token
  const units = data?.units ?? json?.units
  if (token || units) {
    return { token: token ?? undefined, units: units != null ? String(units) : undefined }
  }
  return undefined
}

// Explicit provider-side failure values for requeries. Anything
// unrecognized maps to "pending" (inconclusive), never "failed": the
// reconcile cron refunds on "failed", and an unknown status string or an
// unreachable requery is not evidence the customer's order failed.
const VTUNG_EXPLICIT_FAILURE = /(fail|revers|cancel|refund)/

// Shared by checkStatus and the ambiguous paths inside purchase(): the
// requery (POST /api/v2/requery) takes the request_id WE sent - see
// buildBody, which truncates it to 50 chars, so the same truncation
// applies wherever we requery.
async function checkStatusImpl(providerReference: string, credentials: VtuProviderCredentials): Promise<VtuStatusResult> {
  const baseUrl = credentials.baseUrl || process.env.VTUNG_BASE_URL || "https://vtu.ng/wp-json"

  const token = await getToken(baseUrl, credentials)
  if (!token) {
    // Auth unavailable means never answerable, not "the order failed" -
    // "failed" here would make the reconcile cron refund an unverified
    // order, so it stays pending for an admin to resolve.
    return { status: "pending", message: "VTU.ng authentication failed; requery blocked" }
  }

  try {
    const res = await fetchWithRetry(
      `${baseUrl}/api/v2/requery`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ request_id: providerReference }),
      },
      { retries: 2, timeoutMs: 10_000, retryUnsafe: false },
    )
    let json: any
    try {
      json = (await res.json()) as any
    } catch {
      // Non-JSON answer: UNKNOWN, not failed - keep the order parked and
      // let the cron retry, so we never refund an order that may actually
      // have been delivered.
      return { status: "pending", message: "VTU.ng requery could not be read; will retry", raw: undefined }
    }
    const raw = json?.data?.status as string | undefined
    const rawText = raw == null ? "" : String(raw).toLowerCase()
    const status =
      rawText === "completed-api"
        ? "success"
        : VTUNG_EXPLICIT_FAILURE.test(rawText)
          ? "failed"
          : "pending" // processing-api or anything unrecognized: inconclusive, not failed
    // checkStatus only gets the reference, not the original
    // serviceType, so - same pattern as vtpass.ts's checkStatus -
    // try both extraction shapes; the fields (token/units vs pins)
    // don't collide, so this is safe.
    const deliveredData = extractDeliveredData(json) ?? extractEpinData(json)
    return { status, message: json?.message ?? "", deliveredData, raw: json }
  } catch (err) {
    // Timeout / connection error while requerying: UNKNOWN, not failed.
    // Never interpret "could not ask" as "failed".
    return {
      status: "pending",
      message: err instanceof Error ? `VTU.ng requery unreachable: ${err.message}` : "VTU.ng requery unreachable; will retry",
    }
  }
}

export const vtungAdapter: IVtuProviderAdapter = {
  key: "vtung",
  label: "VTU.ng",
  supportsServices: ["airtime", "data", "cable", "electricity", "betting", "epin"],

  async purchase(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): Promise<VtuPurchaseResult> {
    const baseUrl = credentials.baseUrl || process.env.VTUNG_BASE_URL || "https://vtu.ng/wp-json"
    const endpoint = SERVICE_ENDPOINT[req.serviceType]

    if (!endpoint) {
      return { success: false, message: `VTU.ng does not support service type: ${req.serviceType}` }
    }
    if (req.serviceType === "epin" && !VALID_EPIN_VALUES.has(String(req.planCode))) {
      return {
        success: false,
        message: `VTU.ng ePINs only support denominations of ₦100, ₦200, or ₦500 (got "${req.planCode}")`,
      }
    }

    const token = await getToken(baseUrl, credentials)
    if (!token) {
      return { success: false, message: "VTU.ng authentication failed - check username/password credentials" }
    }

    // The requery (POST /api/v2/requery) takes the request_id WE sent -
    // buildBody truncates it to 50 chars, so requery with that same
    // value. Every ambiguous path below requeries before concluding.
    const requestId = req.internalReference.slice(0, 50)
    try {
      const body = JSON.stringify(buildBody(req))
      let res: Response
      try {
        res = await fetchWithRetry(
          `${baseUrl}${endpoint}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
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
          return unconfirmedPurchaseResult("VTU.ng", requestId, err instanceof Error ? err.message : "transport error")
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
        return unconfirmedPurchaseResult("VTU.ng", requestId, err instanceof Error ? err.message : "unreadable response")
      }

      const data = json?.data
      // VTU.ng returns code:"success" with a status string inside data
      // that can be processing-api / completed-api / refunded / etc.
      // Only "refunded" (all providers failed) or an explicit error
      // code counts as a hard failure here - "processing-api" and
      // "completed-api" both mean the debit went through and the
      // order is in flight, which the router should treat as success
      // (status is then tracked via requery/webhook).
      const status = data?.status as string | undefined
      const statusText = status == null ? "" : String(status).toLowerCase()
      const ok = res.ok && json?.code === "success" && statusText !== "refunded" && statusText !== "cancelled" && statusText !== "failed"

      if (ok) {
        return {
          success: true,
          // "processing-api" is an accepted-but-not-yet-delivered
          // state (see comment above) - only "completed-api" (or any
          // other non-processing status VTU.ng returns) is a confirmed
          // final delivery.
          isPending: statusText === "processing-api",
          providerReference: data?.request_id ?? requestId,
          message: json?.message ?? "Purchase successful via VTU.ng",
          deliveredData:
            req.serviceType === "electricity"
              ? extractDeliveredData(json)
              : req.serviceType === "epin"
                ? extractEpinData(json)
                : undefined,
          raw: json,
        }
      }

      // Not an explicit acceptance. An ambiguous outcome (5xx/408, or a
      // body that reads accepted-but-processing rather than an explicit
      // rejection) must NOT be reported as a clean failure: requery by
      // the request_id we sent, and park as pending when that is
      // inconclusive. Parseable, explicit rejections (4xx / code != 0
      // with a message) still fall through to success:false so the
      // router keeps falling back - including the not-eligible wording
      // its classifier matches on.
      if (isAmbiguousHttpStatus(res) || /(processing|pending)/i.test(String(json?.message ?? ""))) {
        return await resolveSentOutcomeByRequery("VTU.ng", () => checkStatusImpl(requestId, credentials), requestId)
      }

      return {
        success: false,
        message: json?.message ?? "VTU.ng returned a failing status",
        raw: json,
      }
    } catch (err) {
      // Only failures thrown BEFORE the request was sent reach here
      // (config/build errors, DNS, connection refused, TLS handshake).
      return {
        success: false,
        message: err instanceof Error ? err.message : "VTU.ng request failed",
      }
    }
  },

  async checkStatus(providerReference: string, credentials: VtuProviderCredentials): Promise<VtuStatusResult> {
    return checkStatusImpl(providerReference, credentials)
  },
}
