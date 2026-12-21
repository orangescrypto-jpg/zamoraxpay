// src/services/airtimeToCashService.ts
// Service abstraction layer - Airtime to Cash (mySubwallet /api/cash family).
//
// All endpoint shapes below were read from their doc pages (December 2026):
//   POST /api/cash            three steps on ONE path:
//     step 1 {step:1, network(1|2), phone}         -> { status, message, data }
//     step 2 {step:2, network, phone, otp, data}   -> { status, data, balance }
//     step 3 {step:3, network, phone, data, share_pin, amount, callback_url?}
//              200 -> { status, message, newbal } (completed inline)
//              403 -> { status:"fail", message:"Checking transaction..." } - NOT
//                     a real failure; a2c.success / a2c.failed fires at the
//                     callback_url afterwards. NEVER retry a conversion.
//   GET  /api/cash/status/{transid}    -> { status, data:{ transid, network, sender,
//                                         amount, amount_credited, transfer_status,
//                                         created_at, claim } }
//   POST /api/cash/glo/start           { phone, amount, callback_url? }
//              -> { status, message, data:{ reference, link, expires_at, phone,
//                   amount, rate, amount_to_credit } }
//   GET  /api/cash/glo/{reference}     -> { status, data:{ reference, stage,
//                                         transid?, dial_code?, transfer_status? } }
//   POST /api/cash/claim (multipart)   { transid, amount, sms_image, sms_text?,
//                                         callback_url? } -> { status, message,
//                                         data:{ claim_id } }
// Networks: 1 MTN, 2 Airtel on /api/cash (Glo is the separate /glo flow).
// Glo limits: ₦100-₦10,000, one open transfer at a time. MTN/Airtel: min ₦50.
//
// WALLET CREDIT: on a2c.success the user's AIRTIME-TO-CASH balance is
// credited at the admin-set rate (site_settings
// airtime_to_cash_discount_percent, % of the airtime FACE value) via
// creditWallet with type 'a2c_credit' and reference "A2C-<transid>" -
// wallet_transactions.reference is UNIQUE, so the same transfer can
// never credit twice, however many times the callback fires. Duplicate
// delivery is also rejected here by the transfer row's status guard
// (UPDATE ... WHERE status != 'success'). The A2C balance is its own
// withdrawable pool, separate from funded deposits (see
// src/services/withdrawals.ts).
//
// The signed callback itself is handled in
// app/api/airtime-to-cash/callback/[secret]/route.ts (HMAC-SHA256 of the raw
// body keyed with the API key, per their a2c-callbacks page).

import { randomUUID } from "crypto"
import { d1Query } from "@/lib/d1"
import { isFeatureEnabled, getActiveVtuProviders, getVtuProviderCredentials } from "@/src/services/config"
import { getSettingNumber } from "@/src/services/siteSettings"
import { resolveMySubwalletConfig } from "@/src/services/providers/vtu/mysubwallet"
import { creditWallet } from "@/src/services/wallet"
import type { VtuProviderCredentials } from "@/src/services/providers/vtu/types"

export const A2C_NETWORK_IDS: Record<string, number> = { mtn: 1, airtel: 2 }

export function isA2cNetworkSupported(networkLabel: string): boolean {
  return String(networkLabel ?? "").toLowerCase() in A2C_NETWORK_IDS
}

async function resolveProvider(nativeDB?: any): Promise<{ providerKey: string; credentials: VtuProviderCredentials } | null> {
  const active = await getActiveVtuProviders("airtime_to_cash", nativeDB)
  for (const providerConfig of active) {
    if (providerConfig.providerKey !== "mysubwallet") continue // only adapter wired today
    const credentials = await getVtuProviderCredentials(providerConfig.providerKey, nativeDB)
    return { providerKey: providerConfig.providerKey, credentials }
  }
  return null
}

// Whether the on-platform API flow should replace the info page: an admin has
// enabled a provider for airtime_to_cash AND the service flag is on.
export async function isA2cApiMode(nativeDB?: any): Promise<boolean> {
  if (!(await isFeatureEnabled("service_airtime_to_cash", nativeDB))) return false
  const resolved = await resolveProvider(nativeDB)
  return resolved != null
}

// The callback_url every convert/glo-start/claim call carries. Built from the
// app URL so the provider can reach our signed callback route.
export function buildA2cCallbackUrl(): string {
  const base = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || ""
  return base ? `${base.replace(/\/$/, "")}/api/airtime-to-cash/callback` : ""
}

async function providerPost(credentials: VtuProviderCredentials, path: string, body: Record<string, unknown>): Promise<any> {
  const config = resolveMySubwalletConfig(credentials)
  if (!config) throw new Error("mySubwallet API key not configured")
  const res = await fetch(`${config.baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Token ${config.apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  })
  const text = await res.text()
  let json: any
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`mySubwallet returned a non-JSON response (HTTP ${res.status})`)
  }
  return { json, httpStatus: res.status }
}

async function providerGet(credentials: VtuProviderCredentials, path: string): Promise<any> {
  const config = resolveMySubwalletConfig(credentials)
  if (!config) throw new Error("mySubwallet API key not configured")
  const res = await fetch(`${config.baseUrl}${path}`, {
    method: "GET",
    headers: { Authorization: `Token ${config.apiKey}` },
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let json: any
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`mySubwallet returned a non-JSON response (HTTP ${res.status})`)
  }
  return json
}

async function createTransferRow(
  userId: string,
  network: string,
  phone: string,
  amountNaira: number,
  creditRatePercent: number,
  nativeDB?: any,
): Promise<string> {
  const id = randomUUID()
  await d1Query(
    `INSERT INTO a2c_transfers
      (id, user_id, provider_key, network, phone, amount_naira, credit_rate_percent, step, status, callback_url)
     VALUES (?, ?, 'mysubwallet', ?, ?, ?, ?, 'otp_requested', 'pending', ?)`,
    [id, userId, network, phone, amountNaira, creditRatePercent, buildA2cCallbackUrl()],
    nativeDB,
  )
  return id
}

// ── MTN / Airtel 3-step flow ─────────────────────────────────────────

export interface A2cStartResult {
  success: boolean
  message: string
  transferId?: string
}

export async function requestA2cOtp(
  userId: string,
  networkLabel: string,
  phone: string,
  nativeDB?: any,
): Promise<A2cStartResult> {
  if (!(await isA2cApiMode(nativeDB))) {
    return { success: false, message: "Airtime to Cash is not available right now" }
  }
  const networkKey = String(networkLabel ?? "").toLowerCase()
  const networkId = A2C_NETWORK_IDS[networkKey]
  if (!networkId) return { success: false, message: "Only MTN and Airtel lines can be converted through the automatic flow" }
  const digits = String(phone ?? "").replace(/\D/g, "")
  if (digits.length !== 11 || !digits.startsWith("0")) {
    return { success: false, message: "Enter the 11-digit number the airtime is on" }
  }

  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return { success: false, message: "Airtime to Cash is not available right now" }

  const creditRatePercent = await getSettingNumber("airtime_to_cash_discount_percent", 80, nativeDB)
  const transferId = await createTransferRow(userId, networkKey.toUpperCase(), digits, 0, creditRatePercent, nativeDB)

  try {
    const { json } = await providerPost(resolved.credentials, "/api/cash", { step: 1, network: networkId, phone: digits })
    if (String(json?.status ?? "").toLowerCase() === "success") {
      await d1Query(
        `UPDATE a2c_transfers SET data_token = ?, updated_at = datetime('now') WHERE id = ?`,
        [json?.data ? String(json.data) : null, transferId],
        nativeDB,
      )
      return { success: true, message: json?.message ?? "An OTP has been sent to your line. Enter it to continue.", transferId }
    }
    await d1Query(
      `UPDATE a2c_transfers SET status = 'failed', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [json?.message ?? "mySubwallet could not start the conversion", transferId],
      nativeDB,
    )
    return { success: false, message: json?.message ?? "mySubwallet could not start the conversion" }
  } catch (err) {
    await d1Query(
      `UPDATE a2c_transfers SET status = 'failed', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [err instanceof Error ? err.message : "mySubwallet request failed", transferId],
      nativeDB,
    )
    return { success: false, message: err instanceof Error ? err.message : "The conversion could not be started" }
  }
}

export interface A2cConfirmResult {
  success: boolean
  message: string
  balance?: string
}

export async function confirmA2cOtp(userId: string, transferId: string, otp: string, nativeDB?: any): Promise<A2cConfirmResult> {
  const rowResult = await d1Query(
    "SELECT * FROM a2c_transfers WHERE id = ? AND user_id = ? LIMIT 1",
    [transferId, userId],
    nativeDB,
  )
  const row = (rowResult.results ?? [])[0]
  if (!row) return { success: false, message: "Conversion not found" }
  if (row.step !== "otp_requested") return { success: false, message: "This conversion has already moved past the OTP step" }

  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return { success: false, message: "Airtime to Cash is not available right now" }

  const networkId = A2C_NETWORK_IDS[String(row.network).toLowerCase()]
  try {
    const { json } = await providerPost(resolved.credentials, "/api/cash", {
      step: 2,
      network: networkId,
      phone: String(row.phone),
      otp: String(otp ?? "").trim(),
      data: row.data_token ?? "",
    })
    if (String(json?.status ?? "").toLowerCase() === "success") {
      await d1Query(
        `UPDATE a2c_transfers SET step = 'otp_confirmed', data_token = ?, updated_at = datetime('now') WHERE id = ?`,
        [json?.data ? String(json.data) : null, transferId],
        nativeDB,
      )
      return { success: true, message: "OTP confirmed. Enter the amount and your Share PIN to finish.", balance: json?.balance ? String(json.balance) : undefined }
    }
    return { success: false, message: json?.message ?? "The OTP could not be confirmed" }
  } catch (err) {
    return { success: false, message: err instanceof Error ? err.message : "The OTP could not be confirmed" }
  }
}

export interface A2cConvertResult {
  success: boolean
  message: string
  completed?: boolean // true when the provider confirmed inline (200); false + pending means the callback will resolve it
}

export async function convertA2c(
  userId: string,
  transferId: string,
  amountNaira: number,
  sharePin: string,
  nativeDB?: any,
): Promise<A2cConvertResult> {
  const rowResult = await d1Query(
    "SELECT * FROM a2c_transfers WHERE id = ? AND user_id = ? LIMIT 1",
    [transferId, userId],
    nativeDB,
  )
  const row = (rowResult.results ?? [])[0]
  if (!row) return { success: false, message: "Conversion not found" }
  if (row.step !== "otp_confirmed") {
    return { success: false, message: "Confirm the OTP for this conversion first" }
  }
  if (!Number.isFinite(amountNaira) || amountNaira < 50) {
    return { success: false, message: "Minimum conversion is ₦50" }
  }

  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return { success: false, message: "Airtime to Cash is not available right now" }

  const networkId = A2C_NETWORK_IDS[String(row.network).toLowerCase()]
  const body: Record<string, unknown> = {
    step: 3,
    network: networkId,
    phone: String(row.phone),
    data: row.data_token ?? "",
    share_pin: String(sharePin ?? "").trim(),
    amount: amountNaira,
  }
  const callbackUrl = row.callback_url ? String(row.callback_url) : buildA2cCallbackUrl()
  if (callbackUrl) body["callback_url"] = callbackUrl

  try {
    const { json, httpStatus } = await providerPost(resolved.credentials, "/api/cash", body)
    const status = String(json?.status ?? "").toLowerCase()

    if (status === "success") {
      // Completed inline. Credit the wallet right here - the callback may
      // still fire later, and its credit attempt is rejected by the UNIQUE
      // reference (A2C-<transid>) and the status guard below.
      await finalizeA2cSuccess(
        transferId,
        String(json?.data?.transid ?? row.transid ?? ""),
        Number(row.credit_rate_percent),
        nativeDB,
      )
      await d1Query(
        `UPDATE a2c_transfers SET amount_naira = ?, updated_at = datetime('now') WHERE id = ?`,
        [Math.round(amountNaira), transferId],
        nativeDB,
      )
      return { success: true, message: "Airtime converted. Your Airtime-to-Cash balance has been credited.", completed: true }
    }

    if (httpStatus === 403 || /checking transaction/i.test(String(json?.message ?? ""))) {
      // Documented "not a failure" case - the transfer is being verified and
      // a2c.success / a2c.failed will arrive at our callback. Do NOT retry.
      await d1Query(
        `UPDATE a2c_transfers SET step = 'converted', amount_naira = ?, updated_at = datetime('now') WHERE id = ?`,
        [Math.round(amountNaira), transferId],
        nativeDB,
      )
      return {
        success: true,
        message: "Your conversion is being processed. Your Airtime-to-Cash balance is credited automatically once it completes.",
        completed: false,
      }
    }

    await d1Query(
      `UPDATE a2c_transfers SET status = 'failed', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [json?.message ?? "mySubwallet rejected the conversion", transferId],
      nativeDB,
    )
    return { success: false, message: json?.message ?? "mySubwallet rejected the conversion" }
  } catch (err) {
    // Unknown outcome after sending step 3: the transfer may have gone
    // through. NEVER retry a conversion - park it for review.
    await d1Query(
      `UPDATE a2c_transfers SET step = 'converted', amount_naira = ?, status = 'needs_review',
        failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [Math.round(amountNaira), `NEEDS_REVIEW: convert outcome unknown (${err instanceof Error ? err.message : "request failed"}). Do NOT retry the conversion - check the provider dashboard.`, transferId],
      nativeDB,
    )
    return { success: true, message: "Your conversion is being processed. Your Airtime-to-Cash balance is credited automatically once it completes.", completed: false }
  }
}

// Shared credit path for BOTH the inline completion above and the callback
// route. Idempotent twice over: wallet reference "A2C-<transid>" is UNIQUE in
// wallet_transactions, and the UPDATE only fires while the row is not done.
//
// Credits as type 'a2c_credit' - the Airtime-to-Cash pool, NOT the main
// wallet's funded balance. Converted airtime is a separate withdrawable
// bucket (see src/services/withdrawals.ts): the user can withdraw it as
// cash via requestA2cWithdrawal() (admin-reviewed) or move it into their
// main spendable wallet with transferA2cToWallet(), which credits a real
// 'funding' row. Crediting 'funding' here would make converted airtime
// indistinguishable from a bank deposit and instantly refundable.
export async function finalizeA2cSuccess(
  transferId: string,
  transid: string,
  creditRatePercent: number,
  nativeDB?: any,
): Promise<{ creditedKobo: number }> {
  const rowResult = await d1Query("SELECT * FROM a2c_transfers WHERE id = ? LIMIT 1", [transferId], nativeDB)
  const row = (rowResult.results ?? [])[0]
  if (!row) return { creditedKobo: 0 }

  const faceValueKobo = Math.round(Number(row.amount_naira) * 100)
  const creditedKobo = Math.round((faceValueKobo * creditRatePercent) / 100)
  if (creditedKobo <= 0) return { creditedKobo: 0 }

  await creditWallet(
    {
      userId: String(row.user_id),
      amountKobo: creditedKobo,
      type: "a2c_credit",
      reference: `A2C-${transid || transferId}`,
      providerReference: transid ? transid : undefined,
      relatedOrderId: transferId,
      metadata: { service: "airtime_to_cash", network: row.network, creditRatePercent },
    },
    nativeDB,
  )

  await d1Query(
    `UPDATE a2c_transfers SET status = 'success', step = 'done', credited_kobo = ?, transid = COALESCE(?, transid),
      failure_reason = NULL, updated_at = datetime('now')
     WHERE id = ? AND status != 'success'`,
    [creditedKobo, transid || null, transferId],
    nativeDB,
  )
  return { creditedKobo }
}

// ── Glo flow ─────────────────────────────────────────────────────────

export interface A2cGloStartResult {
  success: boolean
  message: string
  transferId?: string
  link?: string
  expiresAt?: string
  amountToCredit?: number
  rate?: number
}

export async function startGloA2c(userId: string, phone: string, amountNaira: number, nativeDB?: any): Promise<A2cGloStartResult> {
  if (!(await isA2cApiMode(nativeDB))) {
    return { success: false, message: "Airtime to Cash is not available right now" }
  }
  if (!Number.isFinite(amountNaira) || amountNaira < 100 || amountNaira > 10_000) {
    return { success: false, message: "Glo conversions accept ₦100 to ₦10,000" }
  }
  const digits = String(phone ?? "").replace(/\D/g, "")
  if (digits.length !== 11 || !digits.startsWith("0")) {
    return { success: false, message: "Enter the 11-digit Glo number the airtime is on" }
  }
  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return { success: false, message: "Airtime to Cash is not available right now" }

  const creditRatePercent = await getSettingNumber("airtime_to_cash_discount_percent", 80, nativeDB)
  const transferId = await createTransferRow(userId, "GLO", digits, Math.round(amountNaira), creditRatePercent, nativeDB)

  const body: Record<string, unknown> = { phone: digits, amount: Math.round(amountNaira) }
  const callbackUrl = buildA2cCallbackUrl()
  if (callbackUrl) body["callback_url"] = callbackUrl

  try {
    const { json } = await providerPost(resolved.credentials, "/api/cash/glo/start", body)
    if (String(json?.status ?? "").toLowerCase() === "success" && json?.data) {
      const d = json.data
      await d1Query(
        `UPDATE a2c_transfers SET step = 'glo_link_sent', reference = ?, glo_link = ?, glo_link_expires_at = ?,
          updated_at = datetime('now') WHERE id = ?`,
        [d.reference ? String(d.reference) : null, d.link ? String(d.link) : null, d.expires_at ? String(d.expires_at) : null, transferId],
        nativeDB,
      )
      return {
        success: true,
        message: json?.message ?? "Open the link, sign in with your Glo Café password, then dial the code shown.",
        transferId,
        link: d.link ? String(d.link) : undefined,
        expiresAt: d.expires_at ? String(d.expires_at) : undefined,
        amountToCredit: d.amount_to_credit != null ? Number(d.amount_to_credit) : undefined,
        rate: d.rate != null ? Number(d.rate) : undefined,
      }
    }
    await d1Query(
      `UPDATE a2c_transfers SET status = 'failed', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [json?.message ?? "mySubwallet could not start the Glo conversion", transferId],
      nativeDB,
    )
    return { success: false, message: json?.message ?? "mySubwallet could not start the Glo conversion" }
  } catch (err) {
    await d1Query(
      `UPDATE a2c_transfers SET status = 'failed', failure_reason = ?, updated_at = datetime('now') WHERE id = ?`,
      [err instanceof Error ? err.message : "mySubwallet request failed", transferId],
      nativeDB,
    )
    return { success: false, message: err instanceof Error ? err.message : "The Glo conversion could not be started" }
  }
}

export interface A2cGloStatusResult {
  success: boolean
  message: string
  stage?: string
  dialCode?: string
  transid?: string
  transferStatus?: string
}

export async function checkGloA2c(userId: string, transferId: string, nativeDB?: any): Promise<A2cGloStatusResult> {
  const rowResult = await d1Query(
    "SELECT * FROM a2c_transfers WHERE id = ? AND user_id = ? LIMIT 1",
    [transferId, userId],
    nativeDB,
  )
  const row = (rowResult.results ?? [])[0]
  if (!row || !row.reference) return { success: false, message: "Glo conversion not found" }
  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return { success: false, message: "Airtime to Cash is not available right now" }

  try {
    const json = await providerGet(resolved.credentials, `/api/cash/glo/${encodeURIComponent(String(row.reference))}`)
    if (String(json?.status ?? "").toLowerCase() !== "success" || !json?.data) {
      // A 404 means the link expired unused - the customer must start again.
      return { success: false, message: json?.message ?? "The Glo link has expired or could not be found. Start the conversion again." }
    }
    const d = json.data
    if (d.transid) {
      await d1Query(
        `UPDATE a2c_transfers SET transid = COALESCE(?, transid), dial_code = COALESCE(?, dial_code),
          updated_at = datetime('now') WHERE id = ?`,
        [d.transid ? String(d.transid) : null, d.dial_code ? String(d.dial_code) : null, transferId],
        nativeDB,
      )
    }
    return {
      success: true,
      message:
        d.stage === "started"
          ? "Sign-in complete. Dial the code shown to send the airtime."
          : "Waiting for the customer to sign in on the Glo page.",
      stage: d.stage ? String(d.stage) : undefined,
      dialCode: d.dial_code ? String(d.dial_code) : undefined,
      transid: d.transid ? String(d.transid) : undefined,
      transferStatus: d.transfer_status ? String(d.transfer_status) : undefined,
    }
  } catch (err) {
    return { success: false, message: err instanceof Error ? err.message : "The Glo status check failed" }
  }
}

// ── Debit-SMS claim ──────────────────────────────────────────────────

export interface A2cClaimResult {
  success: boolean
  message: string
  claimId?: number
}

export async function submitA2cClaim(
  userId: string,
  transferId: string,
  amountNaira: number,
  smsImageBase64: string,
  smsImageMimeType: string,
  smsText: string | undefined,
  nativeDB?: any,
): Promise<A2cClaimResult> {
  const rowResult = await d1Query(
    "SELECT * FROM a2c_transfers WHERE id = ? AND user_id = ? LIMIT 1",
    [transferId, userId],
    nativeDB,
  )
  const row = (rowResult.results ?? [])[0]
  if (!row) return { success: false, message: "Transfer not found" }
  if (!row.transid) return { success: false, message: "This transfer has no provider reference yet - wait for the Glo sign-in or transfer to start" }
  if (!Number.isFinite(amountNaira) || amountNaira < 50) {
    return { success: false, message: "Claim amount must be at least ₦50" }
  }
  if (!smsImageBase64) return { success: false, message: "Upload the debit SMS screenshot" }

  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return { success: false, message: "Airtime to Cash is not available right now" }
  const config = resolveMySubwalletConfig(resolved.credentials)
  if (!config) return { success: false, message: "mySubwallet API key not configured" }

  const bytes = Buffer.from(smsImageBase64, "base64")
  if (bytes.length > 5 * 1024 * 1024) {
    return { success: false, message: "The screenshot must be 5 MB or smaller" }
  }
  const form = new FormData()
  form.append("transid", String(row.transid))
  form.append("amount", String(Math.round(amountNaira)))
  form.append("sms_image", new Blob([bytes], { type: smsImageMimeType || "image/png" }), "sms.png")
  if (smsText) form.append("sms_text", smsText.slice(0, 1000))
  const callbackUrl = row.callback_url ? String(row.callback_url) : buildA2cCallbackUrl()
  if (callbackUrl) form.append("callback_url", callbackUrl)

  try {
    const res = await fetch(`${config.baseUrl}/api/cash/claim`, {
      method: "POST",
      headers: { Authorization: `Token ${config.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(60_000),
    })
    const text = await res.text()
    let json: any
    try {
      json = text ? JSON.parse(text) : {}
    } catch {
      return { success: false, message: `mySubwallet returned a non-JSON response (HTTP ${res.status})` }
    }
    if (String(json?.status ?? "").toLowerCase() === "success") {
      await d1Query(
        `UPDATE a2c_transfers SET step = 'claim_submitted', status = 'claimed', claim_id = ?, updated_at = datetime('now') WHERE id = ?`,
        [json?.data?.claim_id != null ? Number(json.data.claim_id) : null, transferId],
        nativeDB,
      )
      return {
        success: true,
        message: "Claim received. Our team confirms debit SMS claims - usually within 24 hours.",
        claimId: json?.data?.claim_id != null ? Number(json.data.claim_id) : undefined,
      }
    }
    return { success: false, message: json?.message ?? "The claim could not be submitted" }
  } catch (err) {
    return { success: false, message: err instanceof Error ? err.message : "The claim could not be submitted" }
  }
}

// ── Status (transfer + claim object) ─────────────────────────────────

export interface A2cStatusResult {
  success: boolean
  message: string
  transferStatus?: string
  amount?: number
  amountCredited?: number
  claim?: { id?: number; status?: string; reason?: string } | null
}

export async function getA2cStatus(userId: string, transferId: string, nativeDB?: any): Promise<A2cStatusResult> {
  const rowResult = await d1Query(
    "SELECT * FROM a2c_transfers WHERE id = ? AND user_id = ? LIMIT 1",
    [transferId, userId],
    nativeDB,
  )
  const row = (rowResult.results ?? [])[0]
  if (!row) return { success: false, message: "Conversion not found" }
  if (!row.transid) {
    return { success: true, message: "This conversion has not reached the transfer stage yet.", transferStatus: String(row.status) }
  }
  const resolved = await resolveProvider(nativeDB)
  if (!resolved) return { success: false, message: "Airtime to Cash is not available right now" }

  try {
    const json = await providerGet(resolved.credentials, `/api/cash/status/${encodeURIComponent(String(row.transid))}`)
    if (String(json?.status ?? "").toLowerCase() !== "success" || !json?.data) {
      return { success: false, message: json?.message ?? "Transfer status could not be read" }
    }
    const d = json.data
    return {
      success: true,
      message: "Status refreshed.",
      transferStatus: d.transfer_status ? String(d.transfer_status) : undefined,
      amount: d.amount != null ? Number(d.amount) : undefined,
      amountCredited: d.amount_credited != null ? Number(d.amount_credited) : undefined,
      claim: d.claim
        ? { id: d.claim.id, status: d.claim.status ? String(d.claim.status) : undefined, reason: d.claim.reason ? String(d.claim.reason) : undefined }
        : null,
    }
  } catch (err) {
    return { success: false, message: err instanceof Error ? err.message : "Transfer status could not be read" }
  }
}

export interface A2cTransferListItem {
  id: string
  network: string
  phone: string
  amountNaira: number
  creditedKobo: number
  creditRatePercent: number
  step: string
  status: string
  dialCode: string | null
  gloLink: string | null
  createdAt: string
}

export async function listMyA2cTransfers(userId: string, limit = 20, nativeDB?: any): Promise<A2cTransferListItem[]> {
  const result = await d1Query(
    `SELECT id, network, phone, amount_naira, credited_kobo, credit_rate_percent, step, status, dial_code, glo_link, created_at
       FROM a2c_transfers WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    [userId, limit],
    nativeDB,
  )
  return ((result.results ?? []) as any[]).map((r) => ({
    id: String(r.id),
    network: String(r.network),
    phone: String(r.phone),
    amountNaira: Number(r.amount_naira ?? 0),
    creditedKobo: Number(r.credited_kobo ?? 0),
    creditRatePercent: Number(r.credit_rate_percent ?? 0),
    step: String(r.step),
    status: String(r.status),
    dialCode: r.dial_code ? String(r.dial_code) : null,
    gloLink: r.glo_link ? String(r.glo_link) : null,
    createdAt: String(r.created_at),
  }))
}
