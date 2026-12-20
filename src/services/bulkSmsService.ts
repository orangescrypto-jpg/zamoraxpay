// src/services/bulkSmsService.ts
// Service abstraction layer - Bulk SMS (mySubwallet POST /api/bulksms).
//
// Deliberately NOT routed through vtuRouter.ts / runPurchaseFlow.ts, same
// reasoning as internationalTopupService.ts: the product is one message to
// a LIST of recipients, priced as estimated units x a site-settings unit
// price (not a pricing_rules row), and the provider's response reports the
// REAL units used - which can differ from our estimate.
//
// VERIFIED API SHAPE (docs.mysubwallet.ng/reference/bulksms.md + live
// OpenAPI): POST /api/bulksms { sender (max 11 chars), number (comma-
// separated "2347..." strings), message, request-id } -> { status, message,
// units, newbal, system }. request-id IS idempotent, so the send carries
// our reference and is retried safely by fetchWithRetry (retryUnsafe true).
//
// UNITS MATH (site convention; mySubwallet does not publish their table):
//   GSM-7 charset: 160 chars per single SMS, 153 per part when multipart.
//   Unicode (any char outside GSM-7): 70 chars single, 67 per part.
//   units = parts x recipients. When the provider's reported units differ
//   from the estimate, the order is flagged needs_review for the admin.

import { randomUUID } from "crypto"
import { d1Query } from "@/lib/d1"
import { isFeatureEnabled, getActiveVtuProviders, getVtuProviderCredentials } from "@/src/services/config"
import { getSettingNumber } from "@/src/services/siteSettings"
import { resolveMySubwalletConfig } from "@/src/services/providers/vtu/mysubwallet"
import { checkPinWithLimit } from "@/src/services/pinGuard"
import { debitWallet, refundWallet } from "@/src/services/wallet"
import { normalizeNgPhone, isValidNgPhone } from "@/lib/networkDetect"
import { fetchWithRetry } from "@/lib/fetch-with-retry"
import { readJsonOrThrow } from "@/src/services/providers/vtu/safeJson"
import type { VtuProviderCredentials } from "@/src/services/providers/vtu/types"

// GSM-7 basic charset (the characters that count as one unit in the 7-bit
// packing). Everything outside this set forces unicode segmentation.
const GSM7_CHARS = new Set([
  "@", "£", "$", "¥", "è", "é", "ù", "ì", "ò", "Ç", "\n", "Ø", "ø", "\r", "Å", "å", "Δ", "_", "Φ", "Γ", "Λ", "Ω",
  "Π", "Ψ", "Σ", "Θ", "Ξ", "Æ", "æ", "ß", "É", "!", "\"", "#", "¤", "%", "&", "'", "(", ")", "*", "+", ",", "-",
  ".", "/", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", ":", ";", "<", "=", ">", "?", "¡", "A", "B", "C",
  "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y",
  "Z", "Ä", "Ö", "Ñ", "Ü", "§", "¿", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o",
  "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z", "ä", "ö", "ñ", "ü", "à", "^", "{}", "\\", "[", "~", "]",
  "|", "€", " ",
])

export function isUnicodeMessage(message: string): boolean {
  for (const char of message) {
    if (!GSM7_CHARS.has(char)) return true
  }
  return false
}

export interface SmsSegmentation {
  unicode: boolean
  charsPerPart: number
  parts: number
}

export function segmentMessage(message: string): SmsSegmentation {
  const unicode = isUnicodeMessage(message)
  const length = message.length
  const singleLimit = unicode ? 70 : 160
  const multipartLimit = unicode ? 67 : 153
  if (length <= singleLimit) return { unicode, charsPerPart: singleLimit, parts: Math.max(1, length > 0 ? 1 : 0) }
  return { unicode, charsPerPart: multipartLimit, parts: Math.ceil(length / multipartLimit) }
}

export function estimateUnits(message: string, recipientCount: number): number {
  return segmentMessage(message).parts * recipientCount
}

export interface SmsRecipientsResult {
  valid: string[] // normalized 234XXXXXXXXXX, deduped, original order
  invalid: string[]
  duplicatesRemoved: number
}

// Accepts free-form input (paste/CSV text): commas, whitespace, semicolons,
// newlines are all separators. normalizeNgPhone gives local 0-prefix; we
// convert to the provider's 234 format here.
export function parseSmsRecipients(raw: string, maxRecipients: number): SmsRecipientsResult {
  const tokens = String(raw ?? "")
    .split(/[\s,;\n]+/)
    .map((t) => t.trim())
    .filter(Boolean)

  const valid: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  let duplicatesRemoved = 0

  for (const token of tokens) {
    const local = normalizeNgPhone(token)
    if (!isValidNgPhone(local)) {
      invalid.push(token)
      continue
    }
    const intl = `234${local.slice(1)}`
    if (seen.has(intl)) {
      duplicatesRemoved++
      continue
    }
    if (valid.length >= maxRecipients) break
    seen.add(intl)
    valid.push(intl)
  }

  return { valid, invalid, duplicatesRemoved }
}

export function validateSender(sender: string): string | null {
  const trimmed = String(sender ?? "").trim()
  if (!trimmed) return "Sender name is required"
  if (trimmed.length > 11) return "Sender name must be 11 characters or fewer"
  if (!/^[a-zA-Z0-9]+$/.test(trimmed)) return "Sender name can only use letters and numbers"
  return null
}

async function resolveProvider(nativeDB?: any): Promise<{ providerKey: string; credentials: VtuProviderCredentials } | null> {
  const active = await getActiveVtuProviders("bulk_sms", nativeDB)
  for (const providerConfig of active) {
    if (providerConfig.providerKey !== "mysubwallet") continue // only adapter wired today
    const credentials = await getVtuProviderCredentials(providerConfig.providerKey, nativeDB)
    return { providerKey: providerConfig.providerKey, credentials }
  }
  return null
}

export interface BulkSmsSendParams {
  userId: string
  sender: string
  recipients: string[] // already normalized 234-format
  message: string
  transactionPin: string
}

export interface BulkSmsSendResult {
  success: boolean
  orderId?: string
  message: string
  chargedKobo?: number
  estimatedUnits?: number
  actualUnits?: number
  needsReview?: boolean
  newBalanceKobo?: number
}

export async function sendBulkSms(params: BulkSmsSendParams, nativeDB?: any): Promise<BulkSmsSendResult> {
  // 1. Feature flag + PIN gates (same as every other purchase path).
  if (!(await isFeatureEnabled("service_bulk_sms", nativeDB))) {
    return { success: false, message: "This service is currently unavailable. Please try again later." }
  }
  const userResult = await d1Query("SELECT transaction_pin_hash, email FROM users WHERE id = ?", [params.userId], nativeDB)
  const user = userResult.results?.[0]
  if (!user) return { success: false, message: "User not found" }
  if (!user.transaction_pin_hash) {
    return { success: false, message: "Please set a transaction PIN before making purchases" }
  }
  const pinCheck = await checkPinWithLimit(params.userId, params.transactionPin, user.transaction_pin_hash, nativeDB)
  if (!pinCheck.ok) return { success: false, message: pinCheck.message }

  // 2. Validate the message shape.
  const senderError = validateSender(params.sender)
  if (senderError) return { success: false, message: senderError }
  const message = String(params.message ?? "").trim()
  if (!message) return { success: false, message: "Message is required" }
  if (message.length > 1000) return { success: false, message: "Message is too long (maximum 1,000 characters)" }
  if (!params.recipients?.length) return { success: false, message: "At least one valid recipient is required" }
  const maxRecipients = await getSettingNumber("bulk_sms_max_recipients", 500, nativeDB)
  if (params.recipients.length > maxRecipients) {
    return { success: false, message: `This send is limited to ${maxRecipients} numbers per request` }
  }

  // 3. Quote: estimated units x admin-set unit price, charged up front.
  const pricePerUnitKobo = await getSettingNumber("bulk_sms_price_per_unit_kobo", 400, nativeDB)
  const estimatedUnits = estimateUnits(message, params.recipients.length)
  const chargedKobo = estimatedUnits * pricePerUnitKobo
  if (chargedKobo <= 0) return { success: false, message: "Could not price this message" }

  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return { success: false, message: "Bulk SMS is not available right now" }

  const orderId = randomUUID()
  await d1Query(
    `INSERT INTO bulk_sms_orders
      (id, user_id, provider_key, sender, recipients_json, recipient_count, message, estimated_units, charged_kobo, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    [
      orderId, params.userId, resolved.providerKey, params.sender.trim(),
      JSON.stringify(params.recipients), params.recipients.length, message, estimatedUnits, chargedKobo,
    ],
    nativeDB,
  )

  const debit = await debitWallet(
    {
      userId: params.userId,
      amountKobo: chargedKobo,
      type: "purchase",
      reference: `ZPBULK-${orderId}`,
      relatedOrderId: orderId,
      metadata: { service: "bulk_sms", recipientCount: params.recipients.length, estimatedUnits },
    },
    nativeDB,
  )
  if (!debit.success) {
    await d1Query(
      `UPDATE bulk_sms_orders SET status = 'failed', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [debit.message ?? "Insufficient wallet balance", orderId],
      nativeDB,
    )
    return { success: false, message: debit.message ?? "Insufficient wallet balance", orderId }
  }

  // 4. Provider call. request-id = ZPBULK-<orderId> is idempotent on their
  //    side, so retryUnsafe true is safe here (unlike eSIM).
  const config = resolveMySubwalletConfig(resolved.credentials)
  if (!config) {
    await refundWallet(
      { userId: params.userId, amountKobo: chargedKobo, reference: `ZPBULKREF-${orderId}`, relatedOrderId: orderId },
      nativeDB,
    )
    await d1Query(
      `UPDATE bulk_sms_orders SET status = 'refunded', failure_reason = 'mySubwallet API key not configured', updated_at = datetime('now') WHERE id = ?`,
      [orderId],
      nativeDB,
    )
    return { success: false, message: "Bulk SMS is not available right now. Your wallet has been refunded.", orderId }
  }

  const isSandbox = /sandbox\./i.test(config.baseUrl) || config.apiKey.startsWith("sk_test_")
  const body: Record<string, unknown> = {
    sender: params.sender.trim(),
    number: params.recipients.join(","),
    message,
    "request-id": `ZPBULK-${orderId}`,
  }
  if (isSandbox) body["sandbox_status"] = resolved.credentials.sandboxStatus === "fail" ? "fail" : "success"

  try {
    const res = await fetchWithRetry(
      `${config.baseUrl}/api/bulksms`,
      { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Token ${config.apiKey}` }, body: JSON.stringify(body) },
      { retries: 2, timeoutMs: 30_000, retryUnsafe: true },
    )
    const json = await readJsonOrThrow(res, "mySubwallet bulk SMS")
    const status = String(json?.status ?? "").toLowerCase()

    if (status === "success") {
      const actualUnits = Number(json?.units)
      const unitsFinite = Number.isFinite(actualUnits) && actualUnits > 0
      const estimateMismatch = unitsFinite && actualUnits !== estimatedUnits
      // Units mismatch: keep the charge (the send WAS delivered at their
      // real unit count), but flag for admin review of the pricing.
      await d1Query(
        `UPDATE bulk_sms_orders SET status = ?, units = ?, provider_reference = ?, failure_reason = ?, updated_at = datetime('now')
          WHERE id = ?`,
        [
          estimateMismatch ? "needs_review" : "success",
          unitsFinite ? actualUnits : null,
          `ZPBULK-${orderId}`,
          estimateMismatch ? `NEEDS_REVIEW: provider reported ${actualUnits} units vs our estimate of ${estimatedUnits}. Reconcile pricing.` : null,
          orderId,
        ],
        nativeDB,
      )
      return {
        success: true,
        orderId,
        message: estimateMismatch
          ? "Message sent. The final units differed slightly from the estimate - our team is reconciling the charge."
          : "Message sent.",
        chargedKobo,
        estimatedUnits,
        actualUnits: unitsFinite ? actualUnits : undefined,
        needsReview: estimateMismatch,
        newBalanceKobo: debit.newBalanceKobo,
      }
    }

    if (status === "pending") {
      // Their envelope allows "pending" - the send is queued on their side.
      // Debit stands; requery (the VTU reconcile cron handles vtu_orders, so
      // this service keeps its own marker for the admin) resolves it later.
      await d1Query(
        `UPDATE bulk_sms_orders SET failure_reason = 'provider reported pending - requery ZPBULK-${orderId} on their dashboard', updated_at = datetime('now') WHERE id = ?`,
        [orderId],
        nativeDB,
      )
      return { success: true, orderId, message: "Message queued for delivery.", chargedKobo, estimatedUnits, newBalanceKobo: debit.newBalanceKobo }
    }

    // Clear fail: refund.
    await refundWallet(
      { userId: params.userId, amountKobo: chargedKobo, reference: `ZPBULKREF-${orderId}`, relatedOrderId: orderId },
      nativeDB,
    )
    await d1Query(
      `UPDATE bulk_sms_orders SET status = 'refunded', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [json?.message ?? "mySubwallet returned a failing status", orderId],
      nativeDB,
    )
    return { success: false, message: `${json?.message ?? "The message could not be sent"}. Your wallet has been refunded.`, orderId }
  } catch (err) {
    // Unparseable / network failure. With an idempotent request-id a retry
    // by the admin via requery is safe, but an automatic resend is not
    // something this layer does - refund would be wrong if the send actually
    // landed, so park it for review instead.
    const detail = err instanceof Error ? err.message : "mySubwallet bulk SMS request failed"
    await d1Query(
      `UPDATE bulk_sms_orders SET status = 'needs_review', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [`NEEDS_REVIEW: send outcome unknown (${detail}). Requery ZPBULK-${orderId} on the provider dashboard before refunding.`, orderId],
      nativeDB,
    )
    return {
      success: false,
      needsReview: true,
      orderId,
      message: "Your payment went through but the send status is unknown. Our team is checking it.",
    }
  }
}

export interface BulkSmsOrder {
  id: string
  sender: string
  recipientCount: number
  message: string
  estimatedUnits: number
  units: number | null
  chargedKobo: number
  status: string
  failureReason: string | null
  createdAt: string
}

export async function listBulkSmsOrders(userId: string, limit = 50, nativeDB?: any): Promise<BulkSmsOrder[]> {
  const result = await d1Query(
    `SELECT id, sender, recipient_count, message, estimated_units, units, charged_kobo, status, failure_reason, created_at
       FROM bulk_sms_orders WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    [userId, limit],
    nativeDB,
  )
  return ((result.results ?? []) as any[]).map((r) => ({
    id: String(r.id),
    sender: String(r.sender),
    recipientCount: Number(r.recipient_count),
    message: String(r.message),
    estimatedUnits: Number(r.estimated_units ?? 0),
    units: r.units != null ? Number(r.units) : null,
    chargedKobo: Number(r.charged_kobo ?? 0),
    status: String(r.status),
    failureReason: r.failure_reason ? String(r.failure_reason) : null,
    createdAt: String(r.created_at),
  }))
}
