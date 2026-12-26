// src/services/providers/vtu/cheapdatahub.ts
// CheapDataHub VTU adapter — implements IVtuProviderAdapter.
//
// Verified against live docs: https://www.cheapdatahub.ng/api_documentation/
// Live base: https://www.cheapdatahub.ng/api/v1/resellers
// Auth: Authorization: Bearer <API key>
// Responses use status: "true" (string) on success, not "success".
// Exam PIN quantity must be 1, 2, or 5 (enforced here via req.quantity,
// rounded down to the nearest allowed value). product_id (req.planCode)
// carries the pin type (registration vs. result-checker), mapped
// per-provider via provider_plan_mappings. meter_type is read from
// req.meterType (defaults to "prepaid" if unset).

import { fetchWithRetry } from "@/lib/fetch-with-retry"
import { readJsonOrThrow } from "@/src/services/providers/vtu/safeJson"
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
  airtime: "/airtime/purchase/",
  data: "/data/purchase/",
  cable: "/cable/purchase/",
  electricity: "/electricity/purchase/",
  exam_pin: "/exam-pin/purchase/",
}

function buildBody(req: VtuPurchaseRequest) {
  switch (req.serviceType) {
    case "airtime":
      return {
        provider_id: req.networkOrBiller,
        phone_number: req.recipient,
        amount: req.amountKobo / 100,
      }
    case "data":
      return {
        bundle_id: req.planCode,
        phone_number: req.recipient,
      }
    case "electricity":
      return {
        disco_id: req.networkOrBiller,
        meter_number: req.recipient,
        amount: req.amountKobo / 100,
        meter_type: req.meterType === "postpaid" ? "postpaid" : "prepaid",
        phone: req.recipient,
      }
    case "cable":
      return {
        plan_id: req.planCode,
        cardnumber: req.recipient,
        phone: req.recipient,
      }
    case "exam_pin": {
      // CheapDataHub only accepts quantity 1, 2, or 5. req.planCode
      // here is the pin type ("registration" | "result_checker"),
      // mapped per-provider via provider_plan_mappings to
      // CheapDataHub's own product_id.
      const requestedQty = req.quantity && req.quantity > 0 ? req.quantity : 1
      const allowedQty = [1, 2, 5]
      const quantity = allowedQty.includes(requestedQty)
        ? requestedQty
        : allowedQty.reduce((closest, q) => (q <= requestedQty ? q : closest), 1)
      return {
        product_id: req.planCode,
        quantity,
      }
    }
    default:
      return {
        network_id: req.networkOrBiller,
        phone: req.recipient,
        amount: req.amountKobo / 100,
        plan_code: req.planCode,
        reference: req.internalReference,
      }
  }
}

// CheapDataHub's exam-PIN/electricity response field names aren't
// pinned down by public docs the way VTpass's are, so this checks
// every plausible key (seen across similar Nigerian VTU aggregators)
// rather than assuming one shape. If a real response uses a field
// name not covered here, `raw` still has everything for the admin to
// find it in the audit trail and this list should be extended.
function extractDeliveredData(req: VtuPurchaseRequest, json: any): VtuDeliveredData | undefined {
  const data = json?.data ?? json

  if (req.serviceType === "exam_pin") {
    const pinsArray = data?.pins ?? data?.cards ?? data?.epins
    if (Array.isArray(pinsArray) && pinsArray.length > 0) {
      return {
        pins: pinsArray.map((p: any) =>
          typeof p === "string"
            ? { pin: p }
            : { pin: p.pin ?? p.Pin ?? p.epin, serialNumber: p.serial ?? p.Serial ?? p.serial_number },
        ),
      }
    }
    const singlePin = data?.pin ?? data?.epin
    if (singlePin) {
      return { pins: [{ pin: singlePin, serialNumber: data?.serial ?? data?.serial_number }] }
    }
  }

  if (req.serviceType === "electricity") {
    const token = data?.token ?? data?.meter_token
    const units = data?.units ?? data?.token_units
    if (token || units) {
      return { token: token ?? undefined, units: units != null ? String(units) : undefined }
    }
  }

  return undefined
}

// Accepted-but-not-yet-delivered wording, shared by the success and
// failure branches of purchase(): data.status / message "processing"
// markers vs. confirmed delivery.
function looksPendingish(json: any): boolean {
  const subStatus = String(json?.data?.status ?? "").toLowerCase()
  const msg = String(json?.message ?? "").toLowerCase()
  return (
    subStatus === "pending" || subStatus === "processing" || subStatus === "initiated" || msg.includes("processing")
  )
}

// Explicit provider-side failure values for requeries. Anything
// unrecognized maps to "pending" (inconclusive), never "failed": the
// reconcile cron refunds on "failed", and an unknown status string or an
// unreachable requery is not evidence the customer's order failed.
const CHEAPDATAHUB_EXPLICIT_FAILURE = /(fail|revers|cancel|refund)/

async function checkStatusImpl(providerReference: string, credentials: VtuProviderCredentials): Promise<VtuStatusResult> {
  const baseUrl =
    credentials.baseUrl || process.env.CHEAPDATAHUB_BASE_URL || "https://www.cheapdatahub.ng/api/v1/resellers"
  const apiKey = credentials.apiKey || process.env.CHEAPDATAHUB_API_KEY

  if (!apiKey) {
    // Not configured means never answerable, not "the order failed" -
    // "failed" here would make the reconcile cron refund an unverified
    // order, so it stays pending for an admin to resolve.
    return { status: "pending", message: "CheapDataHub API key not configured; requery blocked" }
  }

  try {
    const res = await fetchWithRetry(
      `${baseUrl}/transactions/${providerReference}/`,
      { method: "GET", headers: { Authorization: `Bearer ${apiKey}` } },
      { retries: 2, timeoutMs: 10_000 },
    )
    let json: any
    try {
      json = await readJsonOrThrow(res, "CheapDataHub")
    } catch {
      // Non-JSON answer: UNKNOWN, not failed - keep the order parked and
      // let the cron retry, so we never refund an order that may actually
      // have been delivered.
      return { status: "pending", message: "CheapDataHub requery could not be read; will retry", raw: undefined }
    }
    const raw = json?.data?.status ?? json?.status
    const rawText = raw == null ? "" : String(raw).toLowerCase()
    const status =
      raw === true || rawText === "true" || rawText === "successful" || rawText === "success"
        ? "success"
        : rawText === "pending" || rawText === "processing" || rawText === "initiated"
          ? "pending"
          : raw === false || CHEAPDATAHUB_EXPLICIT_FAILURE.test(rawText)
            ? "failed"
            : "pending" // unrecognized status: inconclusive, not failed
    const deliveredData =
      extractDeliveredData({ serviceType: "exam_pin" } as VtuPurchaseRequest, json) ??
      extractDeliveredData({ serviceType: "electricity" } as VtuPurchaseRequest, json)
    return { status, message: json?.message ?? "", deliveredData, raw: json }
  } catch (err) {
    // Timeout / connection error while requerying: UNKNOWN, not failed.
    // Never interpret "could not ask" as "failed".
    return {
      status: "pending",
      message: err instanceof Error ? `CheapDataHub requery unreachable: ${err.message}` : "CheapDataHub requery unreachable; will retry",
    }
  }
}

export const cheapdatahubAdapter: IVtuProviderAdapter = {
  key: "cheapdatahub",
  label: "CheapDataHub",
  supportsServices: ["airtime", "data", "cable", "electricity", "exam_pin"],

  async purchase(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): Promise<VtuPurchaseResult> {
    const baseUrl =
      credentials.baseUrl || process.env.CHEAPDATAHUB_BASE_URL || "https://www.cheapdatahub.ng/api/v1/resellers"
    const apiKey = credentials.apiKey || process.env.CHEAPDATAHUB_API_KEY

    if (!apiKey) {
      return { success: false, message: "CheapDataHub API key not configured" }
    }

    const endpoint = SERVICE_ENDPOINT[req.serviceType]
    if (!endpoint) {
      return { success: false, message: `CheapDataHub does not support service type: ${req.serviceType}` }
    }

    // NOTE for every ambiguous path below: CheapDataHub's purchase body
    // for these five endpoints carries NO merchant reference, and their
    // status endpoint (checkStatus) is keyed by THEIR transaction id,
    // which only exists once a readable response has come back. So a
    // post-send ambiguity with no readable body has no requery path at
    // all and goes straight to the pending admin-review outcome.
    // FLAG: if their API accepts a merchant reference field on these
    // endpoints, add it in buildBody and thread it through here so
    // these cases can be requeried instead of parked.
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
              Authorization: `Bearer ${apiKey}`,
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
          return unconfirmedPurchaseResult("CheapDataHub", undefined, err instanceof Error ? err.message : "transport error")
        }
        throw err // DNS / refused / TLS handshake: nothing was sent, safe to fail over
      }

      let json: any
      try {
        json = await readJsonOrThrow(res, "CheapDataHub")
      } catch (err) {
        // The response arrived but is unreadable (HTML gateway page,
        // truncated body): the provider may already have processed the
        // purchase. NEVER success:false here either.
        return unconfirmedPurchaseResult("CheapDataHub", undefined, err instanceof Error ? err.message : "unreadable response")
      }

      const ok = res.ok && (json?.status === true || json?.status === "true" || json?.status === "success")

      if (ok) {
        // json.status only tells us CheapDataHub accepted the request.
        // A separate string status (data.status / a "processing"
        // wording in message) is what distinguishes accepted-only from
        // confirmed delivery — same distinct states checkStatus
        // resolves ("pending"/"processing"/"initiated" vs
        // "successful"/"success").
        return {
          success: true,
          isPending: looksPendingish(json),
          providerReference: json.transaction_id ?? json.reference ?? json.data?.reference,
          message: json?.message ?? "Purchase successful via CheapDataHub",
          deliveredData: extractDeliveredData(req, json),
          raw: json,
        }
      }

      // Not an explicit acceptance. An ambiguous outcome (5xx/408, or a
      // body that reads accepted-but-processing rather than an explicit
      // rejection) must NOT be reported as a clean failure: requery with
      // their transaction id when the body carried one, else park as
      // pending for admin review. Parseable, explicit rejections (4xx /
      // failing status) still fall through to success:false below so
      // the router keeps falling back - including the not-eligible
      // wording its classifier matches on.
      const reference = json?.transaction_id ?? json?.reference ?? json?.data?.reference
      if (isAmbiguousHttpStatus(res) || looksPendingish(json)) {
        if (reference) {
          return await resolveSentOutcomeByRequery(
            "CheapDataHub",
            () => checkStatusImpl(String(reference), credentials),
            String(reference),
          )
        }
        return unconfirmedPurchaseResult("CheapDataHub", undefined, `HTTP ${res.status}`)
      }

      return {
        success: false,
        message: json?.message ?? "CheapDataHub returned a failing status",
        raw: json,
      }
    } catch (err) {
      // Only failures thrown BEFORE the request was sent reach here
      // (config/build errors, DNS, connection refused, TLS handshake).
      return {
        success: false,
        message: err instanceof Error ? err.message : "CheapDataHub request failed",
      }
    }
  },

  async checkStatus(providerReference: string, credentials: VtuProviderCredentials): Promise<VtuStatusResult> {
    return checkStatusImpl(providerReference, credentials)
  },
}
