// app/api/airtime-to-cash/callback/[secret]/route.ts
//
// Receives mySubwallet's signed Airtime-to-Cash callbacks. Verified contract
// (https://docs.mysubwallet.ng/reference/a2c-callbacks.md):
//
//   POST, Content-Type: application/json
//   X-mySubwallet-Event:    e.g. "a2c.success" | "a2c.failed" | "a2c.glo.started"
//                           | "a2c.claim.received" | "a2c.claim.approved" | "a2c.claim.rejected"
//   X-mySubwallet-Signature: hex HMAC-SHA256 of the RAW request bytes,
//                           keyed with the API key
//   Body (common fields):  { event, transid, type: "airtime_to_cash",
//                            network, sender, amount (naira),
//                            amount_credited (0 until success),
//                            status: "pending"|"success"|"failed", timestamp,
//                            + claim{...} for claim events,
//                            + reference/receiver/dial_code for glo.started }
//
//   Reply with any 2xx within 15 seconds; retries come at 1, 5 and 15 min.
//   "Handle events by transid and ignore ones you have already processed."
//
// URL / AUTH: path secret (same pattern as the VTU webhook routes) PLUS the
// documented HMAC signature. The API key used for the HMAC is read from the
// mysubwallet provider credentials in D1 (falling back to the env var), so
// rotating the key in the admin panel keeps callback verification working.
//
// WALLET CREDIT (only on a2c.success / a2c.claim.approved with status success):
// the user's wallet is credited at the admin-set rate (site setting
// airtime_to_cash_discount_percent) of the airtime FACE value, via
// creditWallet with reference "A2C-<transid>". wallet_transactions.reference
// is UNIQUE, so the same transfer can NEVER credit twice - no matter how
// many times the callback is retried, whether the convert step already
// completed inline, or whether an approved claim also sends a2c.success for
// the same transid (documented duplicate).
//
// NEVER credits without a verified signature and a resolved transfer row.

import { NextRequest, NextResponse } from "next/server"
import { timingSafeEqual, createHmac } from "node:crypto"
import { d1Query } from "@/lib/d1"
import { getVtuProviderCredentials } from "@/src/services/config"
import { finalizeA2cSuccess } from "@/src/services/airtimeToCashService"
import { getSettingNumber } from "@/src/services/siteSettings"

function secretsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8")
  const b = Buffer.from(expected, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

async function resolveApiKey(): Promise<string | null> {
  const credentials = await getVtuProviderCredentials("mysubwallet")
  return credentials.apiKey || process.env.MYSUBWALLET_API_KEY || null
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ secret: string }> }) {
  const { secret } = await params
  const expectedSecret = process.env.MYSUBWALLET_A2C_WEBHOOK_SECRET || process.env.MYSUBWALLET_WEBHOOK_SECRET
  if (!expectedSecret) {
    console.error("[a2c callback] MYSUBWALLET_A2C_WEBHOOK_SECRET is not set - rejecting all callbacks")
    return NextResponse.json({ error: "Not configured" }, { status: 503 })
  }
  if (!secretsMatch(secret, expectedSecret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  // Read the raw body BEFORE parsing - the HMAC is computed over the exact
  // bytes (their doc: express.raw({ type: "application/json" }) is required).
  const rawBody = await req.text()

  // Signature verification per their a2c-callbacks page: HMAC-SHA256 hex of
  // the raw body, keyed with the API key. A mismatch returns 401 exactly as
  // their sample code does.
  const apiKey = await resolveApiKey()
  const signatureHeader = req.headers.get("x-mysubwallet-signature")
  if (!apiKey || !signatureHeader) {
    console.error("[a2c callback] Missing API key or signature header - rejecting")
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }
  const expectedSignature = createHmac("sha256", apiKey).update(rawBody, "utf8").digest("hex")
  if (!secretsMatch(signatureHeader, expectedSignature)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  let payload: any
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const event = String(payload?.event ?? req.headers.get("x-mysubwallet-event") ?? "")
  const transid = payload?.transid ? String(payload.transid) : null
  const status = String(payload?.status ?? "").toLowerCase()

  // Idempotency: their doc says duplicate deliveries happen and must be
  // handled by transid. The wallet credit below is UNIQUE-referenced by
  // transid, so this event log is for the audit trail, recorded AFTER the
  // money decision (same contract as the VTU webhook routes).
  async function recordEvent(result: string) {
    await d1Query(
      `INSERT INTO vtu_webhook_events (id, provider, order_id, event_type, payload)
       VALUES (?, 'mysubwallet_a2c', ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
      [`${transid ?? "unknown"}:${event}:${Date.now()}`, transid, `${event}:${status}:${result}`, rawBody],
    ).catch(() => undefined) // the audit row must never break the 2xx ack
  }

  if (!transid) {
    console.error("[a2c callback] Callback without a transid:", event)
    await recordEvent("no_transid")
    return NextResponse.json({ ok: true, note: "No transid in payload" })
  }

  // Resolve OUR transfer row by the provider's transid.
  const rowResult = await d1Query("SELECT id, user_id, status FROM a2c_transfers WHERE transid = ? LIMIT 1", [transid])
  const row = (rowResult.results ?? [])[0] as any

  if (event === "a2c.success" && status === "success") {
    const creditRatePercent = await getSettingNumber("airtime_to_cash_discount_percent", 80)
    if (!row) {
      // Callback for a transfer we don't know (e.g. a conversion started
      // from the provider dashboard). Nothing to credit - record and ack.
      console.error("[a2c callback] a2c.success for unknown transid:", transid)
      await recordEvent("unknown_transfer")
      return NextResponse.json({ ok: true, note: "Unknown transfer" })
    }
    // Idempotent credit: finalizeA2cSuccess's UPDATE only fires while the row
    // is not already 'success', and the wallet reference A2C-<transid> is
    // UNIQUE. An approved claim's duplicate a2c.success lands here and
    // credits nothing a second time.
    const { creditedKobo } = await finalizeA2cSuccess(String(row.id), transid, creditRatePercent)
    await recordEvent(creditedKobo > 0 ? `credited_${creditedKobo}` : "already_credited")
    return NextResponse.json({ ok: true })
  }

  if (event === "a2c.failed") {
    if (row) {
      // Only a pending/needs_review row can be failed - never overwrite a
      // credit that already happened.
      await d1Query(
        `UPDATE a2c_transfers SET status = 'failed', failure_reason = ?, updated_at = datetime('now')
          WHERE id = ? AND status NOT IN ('success', 'failed')`,
        [payload?.response ? String(payload.response) : "Transfer failed (mySubwallet callback)", String(row.id)],
      )
    }
    await recordEvent("failed")
    return NextResponse.json({ ok: true })
  }

  if (event === "a2c.glo.started") {
    if (row) {
      await d1Query(
        `UPDATE a2c_transfers SET transid = COALESCE(?, transid), dial_code = COALESCE(?, dial_code),
          step = 'converted', updated_at = datetime('now') WHERE id = ?`,
        [payload?.transid ? String(payload.transid) : null, payload?.dial_code ? String(payload.dial_code) : null, String(row.id)],
      )
    }
    await recordEvent("glo_started")
    return NextResponse.json({ ok: true })
  }

  if (event.startsWith("a2c.claim.")) {
    if (row) {
      const claim = payload?.claim
      if (event === "a2c.claim.approved" && status === "success") {
        const creditRatePercent = await getSettingNumber("airtime_to_cash_discount_percent", 80)
        await finalizeA2cSuccess(String(row.id), transid, creditRatePercent)
      } else {
        await d1Query(
          `UPDATE a2c_transfers SET
            claim_id = COALESCE(?, claim_id),
            failure_reason = ?,
            updated_at = datetime('now')
           WHERE id = ? AND status NOT IN ('success')`,
          [
            claim?.id != null ? Number(claim.id) : null,
            event === "a2c.claim.rejected" && claim?.reason
              ? `Claim rejected: ${String(claim.reason)}${claim.retry_allowed ? " (you can submit the claim again)" : ""}`
              : null,
            String(row.id),
          ],
        )
      }
    }
    await recordEvent(event)
    return NextResponse.json({ ok: true })
  }

  await recordEvent("ignored")
  return NextResponse.json({ ok: true, note: "Event ignored" })
}
