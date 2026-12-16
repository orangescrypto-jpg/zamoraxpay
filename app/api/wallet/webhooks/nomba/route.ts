// app/api/wallet/webhooks/nomba/route.ts
// Nomba webhook - verifies signature, then credits the wallet.
// Same processing contract as the Korapay/Paystack handlers (see
// src/services/paymentWebhook.ts for why the event is recorded AFTER the
// credit, not before): on failure to credit the delivery is STAGED for
// the replay cron and acked 200 (no provider retry storm); on success
// (or on events we deliberately ignore) we return 200 after recording
// the event.
//
// Register this URL on the Nomba dashboard (Developer > Webhook Setup)
// as https://<your-domain>/api/wallet/webhooks/nomba, subscribe to the
// "payment_success" event, and set a webhook SIGNATURE KEY there. That
// signature key must be saved as the `webhookSignatureKey` credential
// for the nomba payment provider in the Admin Panel (or
// NOMBA_WEBHOOK_SIGNATURE_KEY env var) - it is a separate value from the
// API accountId/clientId/clientSecret triple.
//
// CHECKOUT MODEL (the wallet funds via Nomba Checkout, not Virtual
// Accounts): Nomba fires the SAME `payment_success` event for checkout
// payments as for every other inflow ("Card transactions, Virtual
// account payments or PayByTransfer"), signed with the same HMAC scheme
// - so signature verification below is unchanged. What changed is USER +
// REFERENCE RESOLUTION. A checkout order was created through
// nombaAdapter.initialize with our funding reference as orderReference
// and the user's id/site tag as customerId/orderMetaData (both
// documented as "returned / echoed in webhooks"). The docs do NOT pin
// the exact nesting of those echo fields inside the payload, so this
// route resolves defensively, safest candidate first:
//
//   1. Scan the whole payload for our own funding reference (the
//      ZPWF-<uuid> sent as orderReference) and resolve the user from
//      pending_wallet_fundings - exact, deployment-owned, and it also
//      yields the reference needed to mark the funding resolved.
//   2. A customerId echo whose value matches a real row in OUR users
//      table (a foreign property sharing this Nomba account sends ITS
//      user ids, which cannot match ours - same shared-account safety
//      the old virtual-account lookup gave).
//   3. The customer's email looked up in OUR users table.
//
// Anything unresolvable is recorded and acked (Nomba must NOT keep
// retrying it), and the payment still gets credited without the webhook
// by the funding=complete redirect verify and the abandoned-tab
// reconcile check - the webhook is the primary path, not the only one.
//
// SHARED NOMBA ACCOUNT - FORWARDING TO ZAMORAX:
// This Nomba account is also used by zamorax.com, which has its own
// orderReference prefix (ZMX-ORD-/ZMX-SUB-/ZMX-BST-) and its own webhook
// route at ZAMORAX_WEBHOOK_URL (/api/webhooks/nomba). Nomba only allows
// ONE webhook URL per merchant account, so Zamorax cannot register its
// own - this route is the single delivery point for both properties and
// must forward anything that is recognizably Zamorax's before falling
// through to the "not ours, ignore" path below.
//
// This check runs BEFORE this route's own user-resolution paths (not
// after) so a Zamorax payment is never misattributed to a Zamoraxpay
// user by the customerId/email fallback scans - those scan the same
// payload shape and could coincidentally match if the two properties
// ever share an email or a colliding id.
//
// Forward-and-continue, not forward-and-return: the signature has
// already been verified above, so this route still records the event
// and acks 200 itself either way - Zamorax's own route independently
// verifies the signature again and does its own idempotent recordWebhookEvent,
// so double delivery is harmless. If the forward itself fails (Zamorax
// down, network error), log it but DO NOT return 500 here - this
// account's events are not Zamoraxpay's to retry on Zamorax's behalf,
// and Zamorax has its own redirect-verify fallback for exactly this case.

import { NextRequest, NextResponse } from "next/server"
import { nombaAdapter } from "@/src/services/providers/payment/nomba"
import { getPaymentProviderCredentials } from "@/src/services/config"
import { d1Query } from "@/lib/d1"
import { extractNombaFundingSource } from "@/src/services/fundingSource"
import { resolvePendingWalletFunding } from "@/src/services/pendingWalletFundings"
import {
  processFundingWebhook,
  recordWebhookEvent,
  isWebhookEventProcessed,
  stageWebhookReplay,
  type FundingWebhookInput,
} from "@/src/services/paymentWebhook"

// The funding reference the fund route mints: ZPWF-<uuid>, e.g.
// ZPWF-3f2504e0-4f89-11d3-9a8c-0305e82c3301. Only this exact shape is
// treated as "our echo" - Nomba's own generated ids never match it, and
// a broad "starts with ZPWF" match could never false-positive either,
// but the full shape keeps the scan strict anyway.
const OUR_REFERENCE_RE = /^ZPWF-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Zamorax's own reference prefixes (src/services/providers/opay/payment.ts
// generateReference(), reused for its Nomba provider) - order/subscription/
// boost. Checked by prefix only (not the full shape OUR_REFERENCE_RE uses)
// since Zamorax's generator appends a timestamp + random suffix, not a UUID.
const ZAMORAX_REFERENCE_RE = /^ZMX-(ORD|SUB|BST)-/i

/**
 * Depth-limited scan for a Zamorax orderReference echo, same walk as
 * findOurFundingReference but matching the other property's prefix
 * instead of ours. Returns the first matching string.
 */
function findZamoraxReference(node: unknown, depth = 0): string | null {
  if (depth > 6 || node == null) return null
  if (typeof node === "string") {
    const trimmed = node.trim()
    return ZAMORAX_REFERENCE_RE.test(trimmed) ? trimmed : null
  }
  if (typeof node !== "object") return null
  for (const value of Object.values(node as Record<string, unknown>)) {
    const found = findZamoraxReference(value, depth + 1)
    if (found) return found
  }
  return null
}

/**
 * Forward a webhook delivery verbatim to Zamorax's own Nomba webhook
 * route. Best-effort only - see the header comment above for why a
 * failure here must not turn into a 500 toward Nomba.
 */
async function forwardToZamorax(rawBody: string, headers: { signature: string; timestamp: string }) {
  const url = process.env.ZAMORAX_WEBHOOK_URL ?? "https://zamorax.com/api/webhooks/nomba"
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "nomba-signature": headers.signature,
      "nomba-timestamp": headers.timestamp,
    },
    body: rawBody,
  })
  if (!res.ok) {
    throw new Error(`Zamorax webhook forward returned ${res.status}`)
  }
}

/**
 * Depth-limited scan for our funding reference echo. The create-order
 * docs promise orderMetaData is echoed in webhooks but do not document
 * WHERE it lands (data.orderMetaData? data.transaction.*? inside the
 * order object?), so instead of hardcoding a handful of guessed paths
 * this walks the payload looking for the one string only WE could have
 * put there. First match wins; the payloads are small JSON documents.
 */
function findOurFundingReference(node: unknown, depth = 0): string | null {
  if (depth > 6 || node == null) return null
  if (typeof node === "string") {
    const trimmed = node.trim()
    return OUR_REFERENCE_RE.test(trimmed) ? trimmed : null
  }
  if (typeof node !== "object") return null
  for (const value of Object.values(node as Record<string, unknown>)) {
    const found = findOurFundingReference(value, depth + 1)
    if (found) return found
  }
  return null
}

/** All plausible customerId echo paths, most specific first. */
function customerIdCandidates(payload: any): string[] {
  const data = payload?.data ?? {}
  return [
    data?.order?.customerId,
    data?.transaction?.customerId,
    data?.customer?.customerId,
    data?.orderMetaData?.customerId,
    data?.order?.orderMetaData?.customerId,
    data?.transaction?.orderMetaData?.customerId,
  ]
    .filter((v) => typeof v === "string" && v.length > 0)
    .map((v) => String(v))
}

/** All plausible customer-email echo paths. */
function customerEmailCandidates(payload: any): string[] {
  const data = payload?.data ?? {}
  return [data?.order?.customerEmail, data?.customer?.email, data?.transaction?.customerEmail]
    .filter((v) => typeof v === "string" && v.length > 0)
    .map((v) => String(v))
}

export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const signature = req.headers.get("nomba-signature") ?? ""
  const timestamp = req.headers.get("nomba-timestamp") ?? ""

  let payload: any
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const credentials = await getPaymentProviderCredentials("nomba")
  // Nomba signs HMAC-SHA256 (base64-encoded) over a colon-joined subset
  // of the payload PLUS the nomba-timestamp header value, keyed with the
  // webhook signature key configured on the Nomba dashboard - see
  // nomba.ts adapter for the exact algorithm. The scheme is field-position
  // based and reads whatever the payload carries, so it verifies CHECKOUT
  // payment_success events with the same code the VA events used. The
  // neutral interface has one signature-header slot and Nomba needs two
  // header values, so the route packs both into it as JSON.
  const validSignature = nombaAdapter.verifyWebhookSignature(
    rawBody,
    JSON.stringify({ signature, timestamp }),
    credentials,
  )

  if (!validSignature) {
    // Same diagnostic philosophy as the Korapay handler: tell the next
    // debugging session WHICH prerequisite is missing, since a wrong/absent
    // signature key, an unsaved credential blob and "Nomba is not calling
    // us at all" all look identical from the outside.
    const hasSignatureKey = Boolean(credentials.webhookSignatureKey || process.env.NOMBA_WEBHOOK_SIGNATURE_KEY)
    console.error("[nomba webhook] Signature verification failed", {
      hasSignatureKey, // false => the real bug is a missing signature key, not the signing logic
      signatureKeySource: credentials.webhookSignatureKey ? "admin-panel" : process.env.NOMBA_WEBHOOK_SIGNATURE_KEY ? "env-var" : "none",
      signatureHeaderPresent: Boolean(signature),
      timestampHeaderPresent: Boolean(timestamp),
      eventType: payload?.event_type,
      requestId: payload?.requestId ?? payload?.request_id,
      transactionId: payload?.data?.transaction?.transactionId,
    })
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  // Delivery-level idempotency key. Docs: "Every retry of a webhook
  // carries the same payload as the original attempt" and dedupe must
  // key on a stable transaction id - sessionId/transactionId are both
  // payload-stable, requestId is the top-level fallback. This key is
  // ONLY for skipping re-inspection of fully-processed deliveries; the
  // wallet CREDIT idempotency key is the funding reference (see below),
  // so these two never have to be the same value.
  const eventId = payload?.data?.transaction?.sessionId ?? payload?.data?.transaction?.transactionId ?? payload?.requestId ?? payload?.request_id
  if (!eventId) {
    return NextResponse.json({ error: "Missing event transaction reference" }, { status: 400 })
  }
  const eventIdStr = String(eventId)
  const eventType = payload?.event_type ?? "unknown"

  // The credit input as soon as it is fully resolved (user + amount +
  // funding source). If processFundingWebhook throws, the catch below
  // stages exactly this object for the replay cron - no need to re-run
  // the defensive payload scan on the failure path (which is usually a
  // D1 outage, i.e. the worst time to issue more D1 queries).
  let replayInput: FundingWebhookInput | null = null

  try {
    // Cheap early exit for retries of events that FULLY processed. This
    // is an optimisation only - correctness does not depend on it.
    if (await isWebhookEventProcessed(eventIdStr)) {
      return NextResponse.json({ received: true, note: "Already processed" })
    }

    if (eventType === "payment_success") {
      // --- Shared-account forwarding: check for Zamorax's reference
      // prefix BEFORE any of this route's own user-resolution paths run
      // (see header comment for why order matters here).
      const zamoraxReference = findZamoraxReference(payload)
      if (zamoraxReference) {
        try {
          await forwardToZamorax(rawBody, { signature, timestamp })
          console.log("[nomba webhook] Forwarded to Zamorax:", zamoraxReference)
        } catch (err) {
          // Best-effort only - do not fail this delivery over it. Zamorax's
          // own redirect-verify flow still confirms this payment without
          // the webhook; this just means that fallback alone handles it.
          console.error("[nomba webhook] Forward to Zamorax failed (non-fatal):", zamoraxReference, err)
        }
        await recordWebhookEvent("nomba", eventIdStr, eventType, rawBody)
        return NextResponse.json({ received: true, note: "Forwarded to Zamorax" })
      }

      // --- Resolve OUR funding reference + the paying user (see the
      // header comment for why this is a defensive scan, not fixed paths).
      const fundingReference = findOurFundingReference(payload)
      let userId: string | null = null

      if (fundingReference) {
        // Path 1: exact - the pending-fundings row is deployment-owned.
        const fundingResult = await d1Query(
          "SELECT user_id FROM pending_wallet_fundings WHERE reference = ? LIMIT 1",
          [fundingReference],
        )
        userId = (fundingResult.results?.[0]?.user_id as string) ?? null
      }

      if (!userId) {
        // Path 2: customerId echo (we sent auth.uid at initialize). Must
        // match a REAL row in our users table - a foreign property sharing
        // this Nomba account sends its own user ids, which cannot match.
        for (const candidate of customerIdCandidates(payload)) {
          const userResult = await d1Query("SELECT id FROM users WHERE id = ? LIMIT 1", [candidate])
          if (userResult.results?.length) {
            userId = candidate
            break
          }
        }
      }

      if (!userId) {
        // Path 3: the customer's email (we sent it as customerEmail).
        for (const candidate of customerEmailCandidates(payload)) {
          const userResult = await d1Query("SELECT id FROM users WHERE lower(email) = lower(?) LIMIT 1", [candidate])
          const found = userResult.results?.[0]?.id as string | undefined
          if (found) {
            userId = found
            break
          }
        }
      }

      if (!userId) {
        // Not ours (another property's checkout payment on a shared
        // Nomba account). Record so a retry skips re-inspection, and
        // ack - Nomba must NOT keep retrying these. The funding=complete
        // redirect verify and the reconcile check credit the payment
        // without this webhook if it turns out to be ours after all
        // (e.g. an unexpected echo shape).
        console.warn("[nomba webhook] Ignoring payment_success with no resolvable user", {
          eventType,
          deliveryEventId: eventIdStr,
          fundingReferenceFound: fundingReference,
          candidateCustomerIds: customerIdCandidates(payload).length,
          candidateEmails: customerEmailCandidates(payload).length,
        })
        await recordWebhookEvent("nomba", eventIdStr, eventType, rawBody)
        return NextResponse.json({ received: true, note: "Ignored - user not recognized" })
      }

      // Nomba amounts are NAIRA (major units) - convert to our internal
      // kobo. transactionAmount is what the customer actually paid; on a
      // checkout order that equals the order amount (checkout is
      // fixed-amount, unlike the old static-VA transfers).
      const amountNaira = Number(payload?.data?.transaction?.transactionAmount ?? 0)
      const amountKobo = Math.round(amountNaira * 100)

      if (amountKobo > 0) {
        // The credit reference must MATCH the verify path's:
        // processFundingWebhook builds ZPWF-NOMBA-<eventId>, and the
        // verify-and-credit service builds ZPWF-NOMBA-<our reference>.
        // So when the scan recovered the funding reference, THAT is the
        // eventId; the sessionId fallback keeps unresolvable-reference
        // events creditable (worst case it differs from the verify path's
        // reference, and creditWallet's per-reference idempotency is
        // still backed by the pending-funding reconcile loop).
        replayInput = {
          provider: "nomba",
          eventId: fundingReference ?? eventIdStr,
          eventType,
          rawBody,
          userId,
          amountKobo,
          fundingSource: extractNombaFundingSource(payload),
        }
        await processFundingWebhook(replayInput)

        if (fundingReference) {
          // Our own ZPWF-<uuid> echo - same as Korapay's
          // data.reference resolution. Stops this payment from being
          // re-flagged by the abandoned-tab reconciliation check now
          // that it's credited.
          resolvePendingWalletFunding(fundingReference).catch((err) =>
            console.error("[nomba webhook] Failed to mark pending funding resolved (non-fatal):", fundingReference, err),
          )
        }

        return NextResponse.json({ received: true })
      }
    }

    // Nothing to credit (other event type, missing amount). Record it so
    // we don't re-inspect it, and ack.
    await recordWebhookEvent("nomba", eventIdStr, eventType, rawBody)
    return NextResponse.json({ received: true })
  } catch (err) {
    // The wallet credit or a money-moving side effect failed. Stage the
    // already-resolved credit input and ack 200 — the replay cron retries
    // it with idempotent steps until it succeeds, instead of Nomba
    // retry-storming a persistently failing endpoint for hours. Only if
    // STAGING itself fails (D1 outage) do we fall back to 500, keeping
    // Nomba's own retries as the last-resort safety net.
    console.error("[nomba webhook] Processing failed, staging replay:", eventIdStr, err)
    if (replayInput) {
      try {
        await stageWebhookReplay(replayInput, err)
        return NextResponse.json({ received: true, note: "Queued for replay" })
      } catch (stageErr) {
        console.error("[nomba webhook] Staging failed too, requesting provider retry:", eventIdStr, stageErr)
        return NextResponse.json({ error: "Processing failed, please retry" }, { status: 500 })
      }
    }
    // Failed before the user/amount were resolved (e.g. D1 error during the
    // lookups). This may be a real payment, so do NOT record it as processed:
    // ask Nomba to redeliver.
    return NextResponse.json({ error: "Processing failed, please retry" }, { status: 500 })
  }
}
