// src/services/providers/vtu/ambiguousSend.ts
// Shared helpers for the "request sent, outcome unknown" discipline that
// every VTU adapter's purchase() must follow.
//
// THE BUG THIS PREVENTS
// vtuRouter.executeVtuPurchase() treats { success: false } as "try the
// next candidate". If an adapter returns success:false for a request that
// was ALREADY sent to the provider (timeout after send, connection reset
// mid-response, non-JSON body on a 2xx, an unreadable 5xx), a second
// provider can fulfill the same customer order while the first provider
// also delivers it - double delivery, platform eats the cost.
//
// THE RULE
//   - Error thrown BEFORE the request was sent (missing credentials,
//     body-building failure, DNS failure, connection refused, TLS
//     handshake failure - no bytes delivered) -> success:false, router
//     may fall back.
//   - Anything AFTER the request was sent whose outcome is unknown ->
//     NEVER success:false. Requery via the adapter's own status endpoint
//     (using the reference/idempotency key we sent in the request body):
//       * requery confirms success   -> success:true (delivered)
//       * requery confirms failure   -> success:false (safe to fall back)
//       * requery inconclusive/error -> success:true + isPending:true
//         ("sent, outcome unconfirmed"), parked for admin review by the
//         reconciliation cron / orders-needing-review. Never retried,
//         never refunded.
//   - Adapters with no requery mechanism for a call (or no reference to
//     requery with) go straight to the isPending:true outcome.
//
// These helpers are shared; the requery call itself stays per-adapter
// because every provider's status endpoint takes a different parameter.

import type { VtuPurchaseResult, VtuStatusResult } from "@/src/services/providers/vtu/types"

/**
 * True only when the thrown fetch error PROVES no request bytes were
 * delivered: DNS resolution failure, connection refused (nothing
 * listening, TCP never established), TLS/certificate handshake failure
 * (HTTP request is sent only after the handshake), or an unreachable
 * host/network. Everything else thrown by fetch - timeouts, connection
 * resets, socket hang-ups - may have happened AFTER the request was
 * written to the wire, so callers must treat it as ambiguous.
 *
 * fetchWithRetry flattens err.cause into err.message, so both surfaces
 * are checked. Matching is deliberately narrow: an unknown error string
 * must classify as AMBIGUOUS (post-send possible), never as pre-send.
 */
export function isPreSendNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const cause = (err as any).cause
  const causeMsg = cause instanceof Error ? cause.message : cause ? String(cause) : ""
  const msg = `${err.message} ${causeMsg}`.toLowerCase()
  return (
    msg.includes("enotfound") ||
    msg.includes("eai_again") ||
    msg.includes("getaddrinfo") ||
    msg.includes("econnrefused") ||
    msg.includes("ehostunreach") ||
    msg.includes("enetunreach") ||
    /\bcertificate\b/.test(msg) ||
    /\bssl\b/.test(msg) ||
    /\btls\b/.test(msg)
  )
}

/**
 * HTTP statuses where the provider's own app layer may or may not have
 * processed the purchase even though a body came back: a 5xx can be an
 * error AFTER processing or a gateway failure in front of it, and 408
 * means the server gave up reading but may still complete the work.
 * (Plain 4xx client errors with a parseable body are unambiguous
 * rejections and stay success:false - the router must keep falling back
 * for genuinely rejected orders, including the not-eligible wording the
 * router's classifier relies on.)
 */
export function isAmbiguousHttpStatus(res: Response): boolean {
  return res.status >= 500 || res.status === 408
}

/**
 * The "sent, outcome unconfirmed" purchase result. success:true +
 * isPending:true so the router STOPS (no fallback) and purchaseFlow.ts
 * parks the order as pending for admin review - exactly the documented
 * VtuPurchaseResult.isPending contract. providerReference is included
 * only when the provider's status endpoint can actually be queried with
 * it later; orders with no reference are surfaced by the admin review
 * flow (the reconcile cron skips them and flags them for manual
 * resolution).
 */
export function unconfirmedPurchaseResult(
  providerLabel: string,
  providerReference?: string,
  detail?: string,
): VtuPurchaseResult {
  return {
    success: true,
    isPending: true,
    ...(providerReference ? { providerReference } : {}),
    message: `${providerLabel} request was sent but the outcome could not be confirmed${
      detail ? ` (${detail})` : ""
    }. Sent, outcome unconfirmed: parked as pending for admin review, not retried and not refunded.`,
    raw: undefined,
  }
}

/**
 * Runs the adapter's own requery after a post-send ambiguity and maps
 * the result onto the purchase contract:
 *   - "success" -> confirmed delivery (success:true, not pending)
 *   - "failed"  -> provider explicitly rejected/failed the order
 *                  (success:false, safe for the router to fall back)
 *   - anything else, or a requery that itself throws -> the
 *     isPending:true unconfirmed outcome above.
 * `requery` is always the adapter's own checkStatus (or its RequestID
 * variant) with whatever reference was sent in the original request
 * body - never a blind retry of the purchase itself.
 */
export async function resolveSentOutcomeByRequery(
  providerLabel: string,
  requery: () => Promise<VtuStatusResult>,
  providerReference?: string,
): Promise<VtuPurchaseResult> {
  let status: VtuStatusResult
  try {
    status = await requery()
  } catch (err) {
    return unconfirmedPurchaseResult(
      providerLabel,
      providerReference,
      err instanceof Error ? `requery error: ${err.message}` : "requery error",
    )
  }
  if (status.status === "success") {
    return {
      success: true,
      providerReference,
      message: `${providerLabel}: confirmed delivered on requery after an ambiguous response. ${status.message}`.trim(),
      deliveredData: status.deliveredData,
      raw: status.raw,
    }
  }
  if (status.status === "failed") {
    return {
      success: false,
      ...(providerReference ? { providerReference } : {}),
      message: `${providerLabel} confirmed the order failed on requery: ${status.message}`.trim(),
      raw: status.raw,
    }
  }
  return unconfirmedPurchaseResult(providerLabel, providerReference, status.message || "requery inconclusive")
}
