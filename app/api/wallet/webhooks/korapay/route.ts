// app/api/wallet/webhooks/korapay/route.ts
// Korapay webhook - verifies signature, then credits the wallet.
// Never trust webhook amount blindly without signature verification.
//
// Idempotency: the credit itself is idempotent (wallet.ts, UNIQUE
// reference), so this route does NOT use payment_webhook_events as a
// gate. The event is recorded only AFTER the wallet is credited and all
// side effects applied (see src/services/paymentWebhook.ts). If anything
// throws before that, the delivery is STAGED for the replay cron and
// acked with 200 - the old "return 500 so Korapay retries" contract
// meant a stuck payment produced a 24h retry storm, one Workers
// invocation per redelivery, all burning CPU against the same failure.
// The replay cron (/api/cron/replay-webhooks) re-runs the staged credit
// until it succeeds; the credit stays idempotent throughout.

import { NextRequest, NextResponse } from "next/server"
import { korapayAdapter } from "@/src/services/providers/payment/korapay"
import { getPaymentProviderCredentials } from "@/src/services/config"
import { extractKorapayFundingSource } from "@/src/services/fundingSource"
import {
  processFundingWebhook,
  recordWebhookEvent,
  isWebhookEventProcessed,
  stageWebhookReplay,
} from "@/src/services/paymentWebhook"
import { resolvePendingWalletFunding } from "@/src/services/pendingWalletFundings"

export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const signature = req.headers.get("x-korapay-signature") ?? ""

  let payload: any
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const credentials = await getPaymentProviderCredentials("korapay")
  // Korapay signs HMAC-SHA256 of JSON.stringify(payload.data) using the
  // account's Secret Key - not the raw body, and not a separate
  // "webhook secret" (Korapay has none). See korapay.ts adapter.
  const validSignature = korapayAdapter.verifyWebhookSignature(payload?.data, signature, credentials)

  if (!validSignature) {
    // No visibility into failed verifications before this log existed -
    // every prior failure (wrong/missing key, URL not configured,
    // Korapay not calling us at all) looked identical from the outside.
    // This tells us, on the next failure, which of those it actually is.
    const hasSecretKey = Boolean(credentials.secretKey || process.env.KORAPAY_SECRET_KEY)
    console.error("[korapay webhook] Signature verification failed", {
      hasSecretKey, // false => the real bug is a missing/unsaved Secret Key, not the signing logic
      secretKeySource: credentials.secretKey ? "admin-panel" : process.env.KORAPAY_SECRET_KEY ? "env-var" : "none",
      signatureHeaderPresent: Boolean(signature),
      signatureHeaderLength: signature.length,
      eventType: payload?.event,
      reference: payload?.data?.reference,
    })
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  const eventId = payload?.data?.reference ?? payload?.data?.id
  if (!eventId) {
    return NextResponse.json({ error: "Missing event reference" }, { status: 400 })
  }
  const eventIdStr = String(eventId)
  const eventType = payload?.event ?? "unknown"

  try {
    // Cheap early exit for retries of events that FULLY processed. This
    // is an optimisation only - correctness does not depend on it.
    if (await isWebhookEventProcessed(eventIdStr)) {
      return NextResponse.json({ received: true, note: "Already processed" })
    }

    // This Korapay account is SHARED with Zamorax Marketplace - the same
    // webhook secret fires for both platforms. This check stops
    // ZamoraxPay from ever crediting a wallet based on a Marketplace
    // transaction (or vice versa). Not optional.
    const site = payload?.data?.metadata?.site
    const expectedSite = process.env.NEXT_PUBLIC_SITE_TAG || "zamoraxpay.com.ng"
    if (site !== expectedSite) {
      await recordWebhookEvent("korapay", eventIdStr, eventType, rawBody)
      return NextResponse.json({ received: true, note: "Ignored - belongs to a different site" })
    }

    if (payload?.event === "charge.success" && payload?.data?.status === "success") {
      const userId = payload?.data?.metadata?.userId
      const amountKobo = Math.round((payload?.data?.amount ?? 0) * 100)

      if (userId && amountKobo > 0) {
        await processFundingWebhook({
          provider: "korapay",
          eventId: eventIdStr,
          eventType,
          rawBody,
          userId,
          amountKobo,
          fundingSource: extractKorapayFundingSource(payload),
        })

        // Our own reference (ZPWF-<uuid>) is what fund/route.ts wrote
        // to pending_wallet_fundings, and Korapay echoes it back as
        // data.reference. Stops this payment from being re-flagged by
        // the abandoned-tab reconciliation check now that it's credited.
        resolvePendingWalletFunding(eventIdStr).catch((err) =>
          console.error("[korapay webhook] Failed to mark pending funding resolved (non-fatal):", eventIdStr, err),
        )

        return NextResponse.json({ received: true })
      }
    }

    // Nothing to credit (other event type, failed charge, or missing
    // user/amount). Record it so we don't re-inspect it, and ack.
    await recordWebhookEvent("korapay", eventIdStr, eventType, rawBody)
    return NextResponse.json({ received: true })
  } catch (err) {
    // The wallet credit or a money-moving side effect failed. Stage a
    // replay-ready input and ack 200 — the replay cron retries it with
    // idempotent steps until it succeeds. Only if STAGING itself fails
    // (D1 outage) do we fall back to 500, the last-resort way to keep
    // Korapay's own retries as the safety net.
    console.error("[korapay webhook] Processing failed, staging replay:", eventIdStr, err)
    const userId = payload?.data?.metadata?.userId
    const amountKobo = Math.round((payload?.data?.amount ?? 0) * 100)
    // Shared merchant account: the site-tag check must hold on this path too,
    // because the error can be thrown before the check above has run.
    const ours = payload?.data?.metadata?.site === (process.env.NEXT_PUBLIC_SITE_TAG || "zamoraxpay.com.ng")
    if (ours && payload?.event === "charge.success" && payload?.data?.status === "success" && userId && amountKobo > 0) {
      try {
        await stageWebhookReplay(
          {
            provider: "korapay",
            eventId: eventIdStr,
            eventType,
            rawBody,
            userId: String(userId),
            amountKobo,
            fundingSource: extractKorapayFundingSource(payload),
          },
          err,
        )
        return NextResponse.json({ received: true, note: "Queued for replay" })
      } catch (stageErr) {
        console.error("[korapay webhook] Staging failed too, requesting provider retry:", eventIdStr, stageErr)
        return NextResponse.json({ error: "Processing failed, please retry" }, { status: 500 })
      }
    }
    // Non-creditable event failed while being recorded — record is
    // best-effort by contract; ack either way so Korapay doesn't retry
    // something we can never credit.
    await recordWebhookEvent("korapay", eventIdStr, eventType, rawBody).catch(() => {})
    return NextResponse.json({ received: true, note: "Recorded despite processing error" })
  }
}
