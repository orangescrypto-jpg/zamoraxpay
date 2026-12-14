// app/api/wallet/webhooks/nomba/route.ts
// Nomba webhook - verifies signature, then credits the wallet.
// Same processing contract as the Korapay/Paystack handlers (see
// src/services/paymentWebhook.ts for why the event is recorded AFTER the
// credit, not before): on failure to credit we return 500 so Nomba
// retries; on success (or on events we deliberately ignore) we return
// 200 after recording the event.
//
// Register this URL on the Nomba dashboard (Developer > Webhook Setup)
// as https://<your-domain>/api/wallet/webhooks/nomba, subscribe to the
// "payment_success" event, and set a webhook SIGNATURE KEY there. That
// signature key must be saved as the `webhookSignatureKey` credential
// for the nomba payment provider in the Admin Panel (or
// NOMBA_WEBHOOK_SIGNATURE_KEY env var) - it is a separate value from the
// API accountId/clientId/clientSecret triple.
//
// KEY ARCHITECTURAL DIFFERENCE from the Korapay/Paystack webhook flow:
// Nomba Virtual Account transfers do NOT carry a metadata.userId (there
// was no hosted-checkout initialize() call to attach metadata to - the
// customer just transfers money into a dedicated NUBAN from their
// banking app). The paying user is therefore resolved by looking up the
// RECEIVING virtual account number (data.transaction.aliasAccountNumber)
// in user_virtual_accounts. Any credit event whose receiving account is
// not in that table is logged, recorded, and ignored - which also doubles
// as the shared-account safety check: if this Nomba account is ever
// shared with another Zamorax property, that property's virtual accounts
// can never appear in THIS deployment's user_virtual_accounts, so its
// inflows are ignored here the same way the site-tag check ignores
// Marketplace transactions in the Korapay/Paystack handlers.

import { NextRequest, NextResponse } from "next/server"
import { nombaAdapter } from "@/src/services/providers/payment/nomba"
import { getPaymentProviderCredentials } from "@/src/services/config"
import { extractNombaFundingSource } from "@/src/services/fundingSource"
import { findUserIdByVirtualAccountNumber } from "@/src/services/providers/payment/nomba"
import {
  processFundingWebhook,
  recordWebhookEvent,
  isWebhookEventProcessed,
} from "@/src/services/paymentWebhook"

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
  // nomba.ts adapter for the exact algorithm. The neutral interface has
  // one signature-header slot and Nomba needs two header values, so the
  // route packs both into it as JSON (the interface doc explicitly
  // allows provider-specific second-argument shapes).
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
      sessionId: payload?.data?.transaction?.sessionId,
    })
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  // The NIP sessionId is unique per bank transfer and is the same id the
  // verify-by-reference path (nombaAdapter.verify) uses for its wallet
  // credit reference (ZPWF-NOMBA-<sessionId>), so the webhook and the
  // verify flow can never double-credit the same transfer. Fall back to
  // the transactionId when a sessionId is somehow absent.
  const eventId = payload?.data?.transaction?.sessionId ?? payload?.data?.transaction?.transactionId
  if (!eventId) {
    return NextResponse.json({ error: "Missing event transaction reference" }, { status: 400 })
  }
  const eventIdStr = String(eventId)
  const eventType = payload?.event_type ?? "unknown"

  try {
    // Cheap early exit for retries of events that FULLY processed. This
    // is an optimisation only - correctness does not depend on it.
    if (await isWebhookEventProcessed(eventIdStr)) {
      return NextResponse.json({ received: true, note: "Already processed" })
    }

    if (eventType === "payment_success") {
      // Only inflows into one of OUR virtual accounts are wallet fundings.
      // (payment_success also fires for card/checkout flows on shared
      // accounts, which ZamoraxPay does not use Nomba for.)
      const receivingAccountNumber = payload?.data?.transaction?.aliasAccountNumber
      const userId = receivingAccountNumber
        ? await findUserIdByVirtualAccountNumber(String(receivingAccountNumber))
        : null

      if (!userId) {
        // Not our virtual account (another property's inflow on a shared
        // Nomba account, or a checkout payment). Record so a retry skips
        // re-inspection, and ack - Nomba must NOT keep retrying these.
        console.warn("[nomba webhook] Ignoring credit to unrecognized account", {
          eventType,
          sessionId: eventIdStr,
          receivingAccountNumber,
        })
        await recordWebhookEvent("nomba", eventIdStr, eventType, rawBody)
        return NextResponse.json({ received: true, note: "Ignored - virtual account not recognized" })
      }

      // Nomba amounts are NAIRA (major units) - convert to our internal
      // kobo. transactionAmount is the customer's actual transfer amount
      // (a static VA accepts any amount), which is exactly what we credit.
      const amountNaira = Number(payload?.data?.transaction?.transactionAmount ?? 0)
      const amountKobo = Math.round(amountNaira * 100)

      if (amountKobo > 0) {
        await processFundingWebhook({
          provider: "nomba",
          eventId: eventIdStr,
          eventType,
          rawBody,
          userId,
          amountKobo,
          fundingSource: extractNombaFundingSource(payload),
        })

        // NOTE: unlike the Korapay handler, there is no
        // resolvePendingWalletFunding() call here. A VA transfer does not
        // echo back the ZPWF-<uuid> reference of any particular funding
        // attempt (the customer may also transfer with no attempt open at
        // all), so we cannot map sessionId -> attempt reference. Unresolved
        // pending_wallet_fundings rows are harmless: they age out of the
        // reconcile check after 48h, and the fund/verify polling that the
        // bank-transfer UI runs DOES resolve its own reference when it
        // credits via nombaAdapter.verify.
        return NextResponse.json({ received: true })
      }
    }

    // Nothing to credit (other event type, missing amount). Record it so
    // we don't re-inspect it, and ack.
    await recordWebhookEvent("nomba", eventIdStr, eventType, rawBody)
    return NextResponse.json({ received: true })
  } catch (err) {
    // The wallet credit or a money-moving side effect failed. Do NOT
    // record the event, and return 500 so Nomba retries the delivery.
    console.error("[nomba webhook] Processing failed, requesting retry:", eventIdStr, err)
    return NextResponse.json({ error: "Processing failed, please retry" }, { status: 500 })
  }
}
