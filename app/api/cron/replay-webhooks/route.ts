// app/api/cron/replay-webhooks/route.ts
// Re-processes payment webhook deliveries whose credit/side-effect path
// FAILED at delivery time (staged by the Korapay/Paystack/Nomba webhook
// routes - see stageWebhookReplay in src/services/paymentWebhook.ts).
//
// WHY THIS EXISTS (CPU / INVOCATION FIX)
// The webhooks used to answer 500 on a processing failure so the
// provider would redeliver. A payment stuck on, say, a D1 timeout then
// produced a retry storm - Korapay/Paystack/Nomba re-deliver for up to
// 24h with exponential backoff, and every redelivery is another Workers
// invocation burning CPU on a failure that will just repeat. Owning the
// retry turns N redeliveries into ONE bounded cron pass.
//
// SAFETY: every step the replay re-runs is idempotent - creditWallet on
// its UNIQUE(reference), deposit bonus and Korapay charge on derived
// references (see processFundingWebhook) - so replaying a partially
// applied event can never double-credit or double-award. A staged event
// is deleted only after a fully successful pass; failures bump the
// attempt counter and are retried on the next run until
// WEBHOOK_REPLAY_MAX_ATTEMPTS, after which they stay staged with their
// last error for admin review (surface: the counts in this response).
//
// Schedule: every 5 minutes, same cadence as the order-reconcile cron.
// Vercel: add to vercel.json  { "crons": [{ "path": "/api/cron/replay-webhooks", "schedule": "*/5 * * * *" }] }
// Cloudflare: add a Cron Trigger (or point cron-job.org at this URL).

import { NextRequest, NextResponse } from "next/server"
import {
  processFundingWebhook,
  getStagedWebhookReplays,
  deleteWebhookReplay,
  failWebhookReplay,
  countExhaustedWebhookReplays,
} from "@/src/services/paymentWebhook"
import { resolvePendingWalletFunding } from "@/src/services/pendingWalletFundings"
import { verifyCronAuth } from "@/src/services/cronAuth"

// SUBREQUEST BUDGET: a full processFundingWebhook pass costs roughly
// 8-10 subrequests (credit + bonus + charge + funding source + user
// email lookup + email send + event record, some with internal reads).
// 5 events ≈ 40-50 subrequests, inside the Free plan's 50/invocation
// cap. The backlog drains at ~60 events/hour at this size; raise the
// batch on the Paid plan.
const REPLAY_BATCH = 3

export async function GET(req: NextRequest) {
  const authError = await verifyCronAuth(req)
  if (authError) return authError

  const staged = await getStagedWebhookReplays(REPLAY_BATCH)

  const results = []
  let succeeded = 0
  let failed = 0

  for (const stagedEvent of staged) {
    try {
      await processFundingWebhook(stagedEvent.input)
      // Same as the live route: stop the abandoned-tab check re-flagging it.
      if (stagedEvent.input.provider !== "paystack") {
        await resolvePendingWalletFunding(stagedEvent.input.eventId).catch((err) =>
          console.error("[replay-webhooks] Failed to resolve pending funding:", stagedEvent.id, err),
        )
      }
      await deleteWebhookReplay(stagedEvent.id)
      succeeded += 1
      results.push({ eventId: stagedEvent.id, provider: stagedEvent.provider, outcome: "processed" })
    } catch (err) {
      await failWebhookReplay(stagedEvent.id, stagedEvent.attempts, err)
      failed += 1
      results.push({
        eventId: stagedEvent.id,
        provider: stagedEvent.provider,
        outcome: "retry_later",
        message: err instanceof Error ? err.message : "Unexpected replay failure",
      })
    }
  }

  const exhausted = await countExhaustedWebhookReplays()

  return NextResponse.json({
    stagedChecked: staged.length,
    succeeded,
    failed,
    exhausted,
    results,
  })
}
