// app/api/vtu/webhooks/mysubwallet/[secret]/route.ts
//
// Receives mySubwallet's purchase callback. Verified payload shape
// (https://docs.mysubwallet.ng/guides/webhooks.md) - exactly three fields:
//
//   { "status": "success", "request-id": "Data_12345678900", "response": "..." }
//
// Standard purchases (airtime, data, cable, electricity, bulk SMS, exam)
// do NOT normally fire webhooks (their result comes inline in the purchase
// response); this route exists as the documented safety net for anything
// their side delivers asynchronously, and mirrors the Inlomax/Pairgate
// webhook routes' contract.
//
// URL / AUTH: no signature scheme is documented, so this route uses the
// same path-secret pattern as the Inlomax/Pairgate webhook routes:
//
//   https://<your-domain>/api/vtu/webhooks/mysubwallet/<MYSUBWALLET_WEBHOOK_SECRET>
//
// Generate the secret yourself (`openssl rand -hex 32`), set it as an env
// var, then paste the full URL into the Callback URL field on the
// mySubwallet dashboard (app.mysubwallet.ng).
//
// BEHAVIOR (copied from the Pairgate route, not invented):
//   - constant-time path-secret compare
//   - idempotency row in vtu_webhook_events recorded ONLY AFTER processing
//     succeeds (so a failed attempt never swallows their retry)
//   - order resolved from "request-id" via the ZPORD-<orderId> prefix
//   - delivered data attached when present; the documented payload carries
//     none (response is a message string), which is exactly why the
//     reconcile cron re-runs requery for pending exam_pin/electricity
//     orders and flags success-without-delivered-data orders for review.

import { NextRequest, NextResponse } from "next/server"
import { timingSafeEqual } from "node:crypto"
import { d1Query } from "@/lib/d1"
import { getOrderById, attachDeliveredData } from "@/src/services/vtuOrders"
import type { VtuDeliveredData } from "@/src/services/providers/vtu/types"

// Constant-time comparison for the path secret - a plain `!==` on the
// URL segment leaks timing information about how many leading bytes
// matched. Same shape as the Inlomax/Pairgate/VTU.ng webhook routes.
function secretsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8")
  const b = Buffer.from(expected, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function extractOrderId(reference: unknown): string | null {
  if (typeof reference !== "string") return null
  // Our own internal reference format is "ZPORD-<orderId>" (see
  // purchaseFlow.ts's debitReference) - mySubwallet echoes back whatever
  // "request-id" we sent on the original purchase call.
  const match = reference.match(/^ZPORD-(.+)$/)
  return match ? match[1] : null
}

// The documented webhook payload has no pins/token fields, but read
// defensively (data.pins / token) so a future docs revision that adds them
// is captured without a code change to the idempotency/record flow.
function extractDeliveredData(payload: any): VtuDeliveredData | undefined {
  const data = payload?.data ?? payload

  if (Array.isArray(data?.pins) && data.pins.length > 0) {
    return {
      pins: data.pins.map((p: any) =>
        typeof p === "string" ? { pin: p } : { pin: String(p.pin ?? "").trim(), serialNumber: p.serial ?? p.serialNumber },
      ),
    }
  }
  if (data?.token) {
    return { token: String(data.token), units: data.units != null ? String(data.units) : undefined }
  }
  return undefined
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ secret: string }> }) {
  const { secret } = await params
  const expectedSecret = process.env.MYSUBWALLET_WEBHOOK_SECRET
  if (!expectedSecret) {
    // Misconfiguration, not a client error - fail loudly in logs so
    // it gets fixed, but don't leak that detail to the caller.
    console.error("[mysubwallet webhook] MYSUBWALLET_WEBHOOK_SECRET is not set - rejecting all callbacks")
    return NextResponse.json({ error: "Not configured" }, { status: 503 })
  }
  if (!secretsMatch(secret, expectedSecret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  const rawBody = await req.text()

  let payload: any
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const data = payload?.data ?? payload
  const reference: string | undefined = data?.["request-id"] ?? payload?.["request-id"] ?? data?.reference
  const eventId: string = reference ?? `mysubwallet-${Date.now()}-${Math.random()}`

  // Idempotency - mySubwallet documents that "the same event may be
  // delivered more than once"; never double-process the same event.
  const existing = await d1Query("SELECT id FROM vtu_webhook_events WHERE id = ?", [eventId])
  if (existing.results?.length) {
    return NextResponse.json({ received: true, note: "Already processed" })
  }

  const orderId = extractOrderId(reference)
  const eventType = payload?.status ?? data?.status ?? "unknown"

  // Record the idempotency row only AFTER processing succeeds (or after
  // we've determined there's genuinely nothing to process - no resolvable
  // order). Same contract as the Pairgate route: a failed attempt leaves no
  // row, so their retry is free to try again.
  async function recordEvent() {
    await d1Query(
      "INSERT INTO vtu_webhook_events (id, provider, order_id, event_type, payload) VALUES (?, 'mysubwallet', ?, ?, ?)",
      [eventId, orderId, eventType, rawBody],
    )
  }

  if (!orderId) {
    console.error("[mysubwallet webhook] Could not resolve an order from request-id:", reference)
    await recordEvent()
    return NextResponse.json({ received: true, note: "Reference did not match a known order format" })
  }

  const order = await getOrderById(orderId)
  if (!order) {
    console.error("[mysubwallet webhook] No matching order found for id:", orderId)
    await recordEvent()
    return NextResponse.json({ received: true, note: "Order not found" })
  }

  const deliveredData = extractDeliveredData(payload)
  if (deliveredData) {
    // Let this throw on failure - if attaching the delivered data fails,
    // we must NOT record the event as processed, or their retry will be
    // dropped by the idempotency check and the pin/token lost for good.
    await attachDeliveredData(orderId, deliveredData)
  } else if (order.status === "pending") {
    // No pins/token in the payload (the documented shape carries none) and
    // the order is still pending: nothing to attach here. The reconcile
    // cron re-runs requery until a terminal status, and flags any
    // exam_pin/electricity order that ends success without delivered data
    // into Orders Needing Review - see app/api/cron/reconcile-pending-orders.
    console.error(
      "[mysubwallet webhook] Callback received for order",
      orderId,
      "but no pins/token found in payload - check vtu_webhook_events.payload for the real field names and extend extractDeliveredData().",
    )
  }

  await recordEvent()
  return NextResponse.json({ received: true })
}
