// app/api/cron/reconcile-pending-orders/route.ts
// Resolves every VTU order stuck in "pending" - for ANY provider,
// ANY service type - by calling that order's own provider adapter's
// checkStatus(). This is the fix for "site says successful, provider
// still shows processing": purchaseFlow.ts now saves a status of
// "pending" (not "success") whenever an adapter reports isPending, and
// this cron is what eventually resolves it to a real outcome.
//
// Provider-neutral by construction: it reads provider_used off the
// order row and looks up that adapter in the same VTU_PROVIDER_REGISTRY
// every purchase already goes through - no provider-specific branching
// here, and no code changes needed when a new provider is added later.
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

export async function GET(req: NextRequest) {
  const authError = await verifyCronAuth(req)
  if (authError) return authError

  // BATCH SIZE vs SUBREQUEST CAP (FIXED): the Workers Free plan allows
  // only ~50 subrequests per invocation. Each order here costs at least
  // one provider checkStatus() HTTP call plus several D1 queries, so the
  // old 100-orders-per-run blew straight through the cap and the cron
  // died mid-batch ("Too many subrequests") - pending orders then never
  // resolved. 10 orders per run every 5 minutes still clears up to
  // ~120 orders/hour, ample for the pending backlog, while staying
  // inside the cap. Raise this (and add real Cron Triggers) on the
  // Workers Paid plan.
  const pendingOrders = await getPendingOrders(2, 10)

  // app/api/cron/reconcile-pending-orders/route.ts
  // Was: `for (const order of pendingOrders)` - fully sequential, up to
  // 100 rows, each doing an external provider checkStatus() call plus
  // up to ~4 more awaits (refund, resolve, cashback, referral, email).
  // Each order here is independent (different providers, different
  // users), so no per-user/per-seller grouping is needed - unlike
  // auto-reload's per-rule loop below. Changed to bounded concurrent
  // chunks (15/chunk) via runInChunks.
  const chunked = await runInChunks(pendingOrders, 15, async (order: any) => {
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

      // REFUND FIRST, THEN FLIP STATUS. The refund is idempotent
      // (ZPREF-<orderId> is unique in the wallet ledger), so it is safe
      // to run more than once. The status flip is NOT retryable: once an
      // order leaves 'pending' this cron never looks at it again. The
      // old order (flip, then refund) meant a failed refund - e.g. a D1
      // timeout - left the order marked 'failed' with the customer
      // never refunded and nothing left to retry it.
      if (statusResult.status === "failed") {
        await refundWallet({
          userId: order.user_id,
          amountKobo: order.amount_kobo,
          reference: `ZPREF-${order.id}`,
          relatedOrderId: order.id,
        })
      }

      await resolvePendingOrder(order.id, {
        status: statusResult.status,
        deliveredData: statusResult.deliveredData,
        failureReason: statusResult.status === "failed" ? statusResult.message : undefined,
      })

      const userResult = await d1Query("SELECT email, id FROM users WHERE id = ?", [order.user_id])
      const user = userResult.results?.[0]

      if (statusResult.status !== "failed") {
        // Now genuinely confirmed successful - award cashback/referral,
        // same as the synchronous path in purchaseFlow.ts does for an
        // immediately-successful order.
        await awardCashbackForOrder({
          userId: order.user_id,
          orderId: order.id,
          purchaseAmountKobo: order.amount_kobo,
        })
        await maybeAwardReferralBonus(order.user_id).catch((err) =>
          console.error("[reconcile-pending-orders] Referral bonus award failed:", err),
        )
        await maybeAwardAmbassadorCommission(order.user_id, order.id, order.amount_kobo).catch((err) =>
          console.error("[reconcile-pending-orders] Ambassador commission award failed:", err),
        )
      }

      if (user?.email) {
        sendPurchaseReceiptEmail(user.email, {
          serviceType: order.service_type,
          recipient: order.recipient,
          amountNaira: order.amount_kobo / 100,
          status: statusResult.status,
        }).catch((err) => console.error("[reconcile-pending-orders] Receipt email failed:", err))
      }

      return { orderId: order.id, providerUsed: providerKey, resolvedTo: statusResult.status, message: statusResult.message }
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

  return NextResponse.json({ checked: pendingOrders.length, results })
}
