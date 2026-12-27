// app/api/cron/reconcile-pending-orders/route.ts
// Resolves VTU orders stuck in "pending" - for ANY provider, ANY service
// type - by calling that order's own provider adapter's checkStatus().
// This is the fix for "site says successful, provider still shows
// processing": purchaseFlow.ts saves a status of "pending" (not
// "success") whenever an adapter reports isPending, and this cron is
// what eventually resolves it to a real outcome.
//
// Provider-neutral by construction: it reads provider_used off the
// order row and looks up that adapter in the same VTU_PROVIDER_REGISTRY
// every purchase already goes through - no provider-specific branching
// here, and no code changes needed when a new provider is added later.
//
// TWO PHASES, ONE PER INVOCATION (CPU / SUBREQUEST FIX)
// Was: a single pass that, per order, did the provider checkStatus()
// HTTP call AND the whole side-effect chain (refund, status flip,
// cashback, referral, ambassador, email) - 8-12 subrequests per order.
// Even after the batch was cut to 10 orders, a busy run cost 80-120
// subrequests against the Free plan's ~50/invocation cap, so the cron
// died mid-batch ("Too many subrequests") precisely on the runs that
// mattered, and pending orders piled up.
//
// Now the two halves alternate across cron ticks via the
// vtu_reconciliation_checks staging table (migrations/2026-12-cpu-fixes.sql):
//
//   Phase RESOLVE (priority): staged check results exist -> apply their
//   side effects (refund-if-failed, resolve status, cashback, referral,
//   ambassador, receipt email) for up to RESOLVE_BATCH orders, then
//   delete the staged row. ~6-10 subrequests per order.
//
//   Phase CHECK: nothing staged -> requery up to CHECK_BATCH pending
//   orders (credentials + checkStatus each, ~2-3 subrequests) and stage
//   every terminal outcome for the next tick. "Still pending" is not
//   staged - the order is simply retried next run.
//
// One invocation therefore NEVER mixes provider HTTP calls with the
// money side-effect chain, and both phases stay under the cap by
// construction. An order now resolves within ~10 minutes of the
// provider reporting a final status (check on one tick, resolve on the
// next) instead of dying mid-batch; raise both batches on the Paid plan.
//
// Vercel: add to vercel.json  { "crons": [{ "path": "/api/cron/reconcile-pending-orders", "schedule": "*/5 * * * *" }] }
// Cloudflare: add a Cron Trigger in wrangler.toml that fetches this URL every 5 minutes.
// Any other host: point any scheduler at this URL every 5 minutes.

import { NextRequest, NextResponse } from "next/server"
import { getVtuAdapter } from "@/src/services/providers/vtu/registry"
import { getVtuProviderCredentials } from "@/src/services/config"
import { getPendingOrders, resolvePendingOrder } from "@/src/services/vtuOrders"
import { refundWallet } from "@/src/services/wallet"
import { awardCashbackForOrder } from "@/src/services/cashback"
import { maybeAwardReferralBonus } from "@/src/services/referral"
import { maybeAwardAmbassadorCommission } from "@/src/services/ambassador"
import { sendPurchaseReceiptEmail } from "@/src/services/email"
import { d1Query } from "@/lib/d1"
import { verifyCronAuth } from "@/src/services/cronAuth"
import { runInChunks } from "@/lib/concurrency"
// GIFT ORDERS: redemption orders are PREPAID by the gift's creator. When one
// fails, the redeemer's wallet must NOT be refunded (they never paid) - the
// gift reopens instead, and no rewards are paid on it (gifts earn none).
import { isGiftOrder, reopenGiftForFailedOrder } from "@/src/services/gifts"

// Side-effect chain is the expensive half (~6-10 subrequests/order):
// 4 orders ≈ ≤40 subrequests, inside the Free plan cap.
const RESOLVE_BATCH = 4
// Check phase is the cheap half (credentials + checkStatus + stage
// write ≈ 3 subrequests/order): 12 orders ≈ ~37, also inside the cap.
const CHECK_BATCH = 12

export async function GET(req: NextRequest) {
  const authError = await verifyCronAuth(req)
  if (authError) return authError

  // One phase per invocation, RESOLVE first: applying already-checked
  // outcomes is the customer-visible half (refunds land, statuses flip),
  // so it must drain before we queue more checks.
  const stagedPeek = await d1Query("SELECT order_id FROM vtu_reconciliation_checks WHERE checked_at <= datetime('now') LIMIT 1")
  const hasStagedChecks = (stagedPeek.results?.length ?? 0) > 0

  if (hasStagedChecks) {
    return resolvePhase()
  }
  return checkPhase()
}

// ── Phase 2: apply staged check results ─────────────────────────────
// Joins the staging table against the orders table so already-resolved
// orders (e.g. the provider's own webhook got there first) are skipped
// and their stale staged rows deleted instead of double-processed.
async function resolvePhase(): Promise<NextResponse> {
  const staged = await d1Query(
    `SELECT c.order_id, c.status, c.message, c.delivered_data,
            o.user_id, o.amount_kobo, o.service_type, o.recipient, o.provider_used
       FROM vtu_reconciliation_checks c
       JOIN vtu_orders o ON o.id = c.order_id
      WHERE o.status = 'pending' AND c.checked_at <= datetime('now')
      ORDER BY c.checked_at ASC
      LIMIT ?`,
    [RESOLVE_BATCH],
  )
  const rows = staged.results ?? []

  const results = []
  for (const row of rows) {
    const orderId = row.order_id as string
    const status = row.status as "success" | "failed"
    try {
      // GIFT CHECK FIRST: a gift redemption order is prepaid by the
      // creator. A failed one reopens the gift (somebody can claim it
      // again, or the creator can cancel for a refund of their own money)
      // and the redeemer's wallet is never touched - they paid nothing.
      const giftOrder = await isGiftOrder(orderId)
      if (giftOrder && status === "failed") {
        await reopenGiftForFailedOrder(orderId, row.message ?? "provider reported failure")
      }

      // REFUND FIRST, THEN FLIP STATUS - same contract as the old
      // single-pass version. The refund is idempotent (ZPREF-<orderId>
      // is unique in the wallet ledger), the status flip is not
      // retryable: once an order leaves 'pending' this phase never
      // sees it again, so a failed refund before the flip is the only
      // safe order. Gift orders skip the refund entirely: the prepaid
      // money belongs to the creator, not the redeemer in user_id.
      if (status === "failed" && !giftOrder) {
        await refundWallet({
          userId: row.user_id as string,
          amountKobo: row.amount_kobo as number,
          reference: `ZPREF-${orderId}`,
          relatedOrderId: orderId,
        })
      }

      await resolvePendingOrder(orderId, {
        status,
        deliveredData: row.delivered_data ? safeParseDeliveredData(row.delivered_data as string) : undefined,
        failureReason: status === "failed" ? ((row.message as string) ?? undefined) : undefined,
      })

      // mySubwallet (and any provider whose requery carries no pins/token):
      // an exam pin or electricity order can resolve to success WITHOUT the
      // PIN/token ever arriving (the webhook and requery both omit them).
      // The customer sees "being processed" until this point; flag the order
      // for manual delivery so it lands in Orders Needing Review instead of
      // silently looking complete with nothing in it.
      const needsManualDelivery =
        status === "success" &&
        (row.service_type === "exam_pin" || row.service_type === "electricity") &&
        !row.delivered_data
      if (needsManualDelivery) {
        await d1Query(
          `UPDATE vtu_orders SET failure_reason = ?, updated_at = datetime('now')
            WHERE id = ? AND (delivered_data IS NULL OR delivered_data = '')`,
          [
            `NEEDS_REVIEW: delivered as success but no PIN/token arrived from ${row.provider_used ?? "the provider"} (their requery/webhook carry none). Retrieve it from the provider dashboard and deliver to the customer.`,
            orderId,
          ],
        ).catch((err) => console.error("[reconcile-pending-orders] review flag failed:", orderId, err))
      }

      if (status !== "failed") {
        // Genuinely confirmed successful - award cashback/referral,
        // same as the synchronous path in purchaseFlow.ts does for an
        // immediately-successful order. Gift orders are skipped: gifts
        // never earn cashback, referral or ambassador rewards (the
        // creation counted as the purchase, and a redemption must not
        // pay a second round of rewards on the same value).
        if (!giftOrder) {
          await awardCashbackForOrder({
            userId: row.user_id as string,
            orderId,
            purchaseAmountKobo: row.amount_kobo as number,
          })
          await maybeAwardReferralBonus(row.user_id as string).catch((err) =>
            console.error("[reconcile-pending-orders] Referral bonus award failed:", err),
          )
          await maybeAwardAmbassadorCommission(row.user_id as string, orderId, row.amount_kobo as number).catch((err) =>
            console.error("[reconcile-pending-orders] Ambassador commission award failed:", err),
          )
        }
      }

      const userResult = await d1Query("SELECT email FROM users WHERE id = ?", [row.user_id])
      const email = userResult.results?.[0]?.email as string | undefined
      if (email) {
        sendPurchaseReceiptEmail(email, {
          serviceType: row.service_type as string,
          recipient: row.recipient as string,
          amountNaira: (row.amount_kobo as number) / 100,
          status,
        }).catch((err) => console.error("[reconcile-pending-orders] Receipt email failed:", err))
      }

      // Only after everything applied - same "row means pending" contract
      // the payment webhooks use for payment_webhook_events.
      await d1Query("DELETE FROM vtu_reconciliation_checks WHERE order_id = ?", [orderId])
      results.push({ orderId, resolvedTo: status, message: row.message })
    } catch (err) {
      // Keep the row but push it back 30 minutes, so one broken order cannot
      // hold the cron in the resolve phase and stop all provider checks.
      await d1Query(
        "UPDATE vtu_reconciliation_checks SET checked_at = datetime('now', '+30 minutes') WHERE order_id = ?",
        [orderId],
      ).catch(() => {})
      results.push({
        orderId,
        resolvedTo: "error",
        message: err instanceof Error ? err.message : "Unexpected error during resolution",
      })
    }
  }

  // Clean up staged rows whose order left 'pending' before this phase
  // ran (webhook resolved it in between) - they no longer mean anything.
  await d1Query(
    `DELETE FROM vtu_reconciliation_checks
      WHERE order_id IN (SELECT c.order_id FROM vtu_reconciliation_checks c
                          LEFT JOIN vtu_orders o ON o.id = c.order_id
                          WHERE o.id IS NULL OR o.status != 'pending')`,
  )

  return NextResponse.json({ phase: "resolve", processed: rows.length, results })
}

// ── Phase 1: requery providers, stage terminal outcomes ─────────────
async function checkPhase(): Promise<NextResponse> {
  const pendingOrders = await getPendingOrders(2, CHECK_BATCH)

  const chunked = await runInChunks(pendingOrders, 6, async (order: any) => {
    const providerKey = order.provider_used as string | null
    const providerReference = order.provider_reference as string | null

    if (!providerKey || !providerReference) {
      return {
        orderId: order.id,
        providerUsed: providerKey,
        resolvedTo: "skipped",
        message: "Missing provider_used or provider_reference - cannot requery",
      }
    }

    const adapter = getVtuAdapter(providerKey)
    if (!adapter) {
      return {
        orderId: order.id,
        providerUsed: providerKey,
        resolvedTo: "skipped",
        message: "No adapter registered for this provider key",
      }
    }

    try {
      const credentials = await getVtuProviderCredentials(providerKey)
      const statusResult = await adapter.checkStatus(providerReference, credentials)

      // Still genuinely pending (or this provider has no requery
      // endpoint at all, e.g. ConnectBridge - see its checkStatus
      // comment) - leave the order as-is and try again next run.
      if (statusResult.status === "pending") {
        return { orderId: order.id, providerUsed: providerKey, resolvedTo: "still_pending", message: statusResult.message }
      }

      // Terminal outcome - stage it for the resolve phase (next cron
      // tick). One INSERT, no side effects in this phase.
      await d1Query(
        `INSERT OR REPLACE INTO vtu_reconciliation_checks (order_id, provider_used, status, message, delivered_data)
         VALUES (?, ?, ?, ?, ?)`,
        [
          order.id,
          providerKey,
          statusResult.status,
          statusResult.message ?? null,
          statusResult.deliveredData ? JSON.stringify(statusResult.deliveredData) : null,
        ],
      )
      return { orderId: order.id, providerUsed: providerKey, resolvedTo: "staged", message: statusResult.message }
    } catch (err) {
      return {
        orderId: order.id,
        providerUsed: providerKey,
        resolvedTo: "error",
        message: err instanceof Error ? err.message : "Unexpected error during reconciliation",
      }
    }
  })

  const results = chunked.map((c) =>
    c.result ?? {
      orderId: c.item.id,
      providerUsed: c.item.provider_used as string | null,
      resolvedTo: "error",
      message: c.error instanceof Error ? c.error.message : "Unexpected error during reconciliation",
    },
  )

  return NextResponse.json({ phase: "check", checked: pendingOrders.length, results })
}

// delivered_data rides through the staging table as JSON TEXT; a
// malformed value must never break the resolve phase.
function safeParseDeliveredData(json: string): any {
  try {
    return JSON.parse(json)
  } catch {
    return undefined
  }
}
