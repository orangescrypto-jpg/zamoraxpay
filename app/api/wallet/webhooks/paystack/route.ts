// app/api/wallet/webhooks/paystack/route.ts
// Paystack webhook - same signature-verification + idempotency pattern
// as the Korapay handler. See src/services/paymentWebhook.ts for why the
// event is recorded AFTER the credit, not before.
//
// CPU/INVOCATION FIX: on a processing failure the delivery is STAGED for
// the replay cron (/api/cron/replay-webhooks) and acked with 200, instead
// of returning 500 and letting Paystack retry-storm for hours.

import { NextRequest, NextResponse } from "next/server"
import { paystackAdapter } from "@/src/services/providers/payment/paystack"
import { getPaymentProviderCredentials } from "@/src/services/config"
import { extractPaystackFundingSource } from "@/src/services/fundingSource"
import {
  processFundingWebhook,
  recordWebhookEvent,
  isWebhookEventProcessed,
  stageWebhookReplay,
} from "@/src/services/paymentWebhook"

export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const signature = req.headers.get("x-paystack-signature") ?? ""

  const credentials = await getPaymentProviderCredentials("paystack")
  const validSignature = paystackAdapter.verifyWebhookSignature(rawBody, signature, credentials)

  if (!validSignature) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  let payload: any
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const eventId = payload?.data?.reference ?? payload?.data?.id?.toString()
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

    // Since this Paystack account is SHARED with Zamorax Marketplace, the
    // same webhook secret fires for both platforms' transactions. This
    // check is what keeps ZamoraxPay from ever crediting a wallet based on
    // a Marketplace transaction (or vice versa) - it is not optional.
    const site = payload?.data?.metadata?.site
    const expectedSite = process.env.NEXT_PUBLIC_SITE_TAG || "zamoraxpay.com.ng"
    if (site !== expectedSite) {
      await recordWebhookEvent("paystack", eventIdStr, eventType, rawBody)
      return NextResponse.json({ received: true, note: "Ignored - belongs to a different site" })
    }

    if (payload?.event === "charge.success" && payload?.data?.status === "success") {
      const userId = payload?.data?.metadata?.userId
      const amountKobo = payload?.data?.amount ?? 0

      if (userId && amountKobo > 0) {
        await processFundingWebhook({
          provider: "paystack",
          eventId: eventIdStr,
          eventType,
          rawBody,
          userId,
          amountKobo,
          fundingSource: extractPaystackFundingSource(payload),
        })
        return NextResponse.json({ received: true })
      }
    }

    // Nothing to credit (other event type, failed charge, or missing
    // user/amount). Record it so we don't re-inspect it, and ack.
    await recordWebhookEvent("paystack", eventIdStr, eventType, rawBody)
    return NextResponse.json({ received: true })
  } catch (err) {
    // The wallet credit or a money-moving side effect failed. Stage a
    // replay-ready input and ack 200 — the replay cron retries it with
    // idempotent steps until it succeeds. Only if STAGING itself fails
    // (D1 outage) do we fall back to 500, the last-resort way to keep
    // Paystack's own retries as the safety net.
    console.error("[paystack webhook] Processing failed, staging replay:", eventIdStr, err)
    const userId = payload?.data?.metadata?.userId
    const amountKobo = payload?.data?.amount ?? 0
    // Shared merchant account: the site-tag check must hold on this path too,
    // because the error can be thrown before the check above has run.
    const ours = payload?.data?.metadata?.site === (process.env.NEXT_PUBLIC_SITE_TAG || "zamoraxpay.com.ng")
    if (ours && payload?.event === "charge.success" && payload?.data?.status === "success" && userId && amountKobo > 0) {
      try {
        await stageWebhookReplay(
          {
            provider: "paystack",
            eventId: eventIdStr,
            eventType,
            rawBody,
            userId: String(userId),
            amountKobo,
            fundingSource: extractPaystackFundingSource(payload),
          },
          err,
        )
        return NextResponse.json({ received: true, note: "Queued for replay" })
      } catch (stageErr) {
        console.error("[paystack webhook] Staging failed too, requesting provider retry:", eventIdStr, stageErr)
        return NextResponse.json({ error: "Processing failed, please retry" }, { status: 500 })
      }
    }
    // Non-creditable event failed while being recorded — record is
    // best-effort by contract; ack either way so Paystack doesn't retry
    // something we can never credit.
    await recordWebhookEvent("paystack", eventIdStr, eventType, rawBody).catch(() => {})
    return NextResponse.json({ received: true, note: "Recorded despite processing error" })
  }
}
