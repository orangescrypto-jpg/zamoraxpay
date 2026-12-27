// src/services/gifts.ts
// Gift codes: a creator pays from their wallet the moment the gift is
// created, receives a shareable code, and a logged-in redeemer claims it.
//
// MONEY RULES
//   - The wallet is debited BEFORE any code exists. Create order:
//     verify PIN -> insert the gift row as 'pending_payment' -> debitWallet
//     with the UNIQUE reference ZPGIFT-<giftId> -> only after the debit
//     succeeds flip the row to 'active' and hand the code back. A failed
//     debit (insufficient balance) deletes the row and no code is ever
//     returned. A code can therefore never exist for money that was not
//     taken, and retries/double taps cannot double charge (the UNIQUE
//     reference makes the second debit an idempotent no-op).
//   - Cancel/refund credits the creator with type 'gift_refund' reference
//     ZPGIFTREF-<giftId>. Expired gifts auto-refund through the
//     /api/cron/expire-gifts route with the same reference, so a cancel
//     racing the cron is a no-op on the loser's side.
//   - Redeeming a wallet-fund gift credits the REDEEMER's own wallet with
//     type 'gift_redeem' reference ZPGIFTRD-<giftId>.
//   - POOL POLICY (documented here and in withdrawals.ts): gift_refund and
//     gift_redeem are SPEND-ONLY credits. They are never 'funding' credits,
//     so cancelling or receiving gifts can never grow the withdrawable
//     funded pool - gifts cannot be used to launder deposits into
//     withdrawals. gift_create is an ordinary funded-pool debit.
//   - REWARDS POLICY: creating a gift counts as the creator's purchase for
//     analytics only; NEITHER creating NOR redeeming a gift ever awards
//     cashback, referral or ambassador commission or spin tickets (the
//     fulfillment service deliberately composes the low-level provider
//     pieces instead of runPurchaseFlow for exactly this reason).
//
// CODES
//   - Generated from a cryptographically secure random source in a
//     readable format (alphabet excludes 0, O, 1, I). Only a SHA-256 hash
//     is stored for lookup; an AES-GCM encrypted copy lets the creator see
//     their own codes again in "My Gifts". The encryption key comes from
//     the GIFT_CODE_KEY env var and falls back to SUPABASE_JWT_SECRET so a
//     deployment does not need new configuration to ship this feature.
//
// RACE SAFETY
//   - Redeem claims the gift with ONE guarded statement
//     (UPDATE ... SET status='redeeming' ... WHERE id=? AND status='active'
//     AND expires_at > now). Zero rows changed means someone else claimed
//     it first. On provider failure the gift is set back to 'active' with
//     no refund to anyone (the creator's money stays in the gift).
//   - A gift stuck in 'redeeming' (process died mid-fulfillment) is
//     recovered by the expire-gifts cron: a terminal-failed order reopens
//     the gift; a pending order keeps it claimed until reconciliation
//     resolves it.

import { randomUUID, randomBytes } from "crypto"
import { d1Query } from "@/lib/d1"
import { debitWallet, creditWallet } from "@/src/services/wallet"
import { getSettingNumber } from "@/src/services/siteSettings"
import { isFeatureEnabled } from "@/src/services/config"
import { checkPinWithLimit } from "@/src/services/pinGuard"
import { isNumberBlocked } from "@/src/services/blockedNumbers"
import { lookupPrice } from "@/src/services/pricing"
// Client-safe shared type definitions (the gift pages import the same
// constants from lib/giftTypes.ts - one source of truth, no server code).
import { GIFT_TYPES, GIFT_TYPE_LABELS, type GiftType } from "@/lib/giftTypes"

export { GIFT_TYPES, GIFT_TYPE_LABELS }
export type { GiftType }

// Feature flag per gift type; the master flag service_gift gates everything.
export function giftFlagKey(type: GiftType): string {
  return `service_gift_${type}`
}

export async function isGiftTypeEnabled(type: GiftType, nativeDB?: any): Promise<boolean> {
  if (!(await isFeatureEnabled("service_gift", nativeDB))) return false
  return isFeatureEnabled(giftFlagKey(type), nativeDB)
}

// ── Code format ──────────────────────────────────────────────────────────────
// 12 characters from an unambiguous alphabet (no 0/O/1/I), grouped as
// ZP-XXXXX-XXXXX. ~32.7 bits of entropy - fine for a rate-limited,
// logged-in-only redemption surface with attempt locking (see below).
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"

function randomCodeChars(length: number): string {
  // node:crypto's randomBytes (already the CSPRNG the rest of this
  // codebase relies on via randomUUID) works on Workers through the
  // opennextjs node compat layer and on plain Node alike.
  const bytes = randomBytes(length)
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("")
}

export function generateGiftCode(): string {
  const a = randomCodeChars(5)
  const b = randomCodeChars(5)
  return `ZP-${a}-${b}`
}

/** Uppercase and strip everything that is not a letter or digit. */
export function normalizeGiftCode(raw: string): string {
  return String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "")
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value)
  const digest = await (globalThis as any).crypto.subtle.digest("SHA-256", data)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

// ── Encryption (creator-only code recovery) ─────────────────────────────────
// AES-256-GCM via Web Crypto (works on Workers and Node 18+). Key material:
// GIFT_CODE_KEY env var if set (recommended - add it to .env.local, see
// .env.local.example). SUPABASE_JWT_SECRET is NOT an env var this app
// declares anywhere (only SUPABASE_SERVICE_ROLE_KEY and the public URL/anon
// key are), so that fallback was dead on arrival for anyone who only set up
// the documented vars - it's kept only in case an operator has set it
// separately, and SUPABASE_SERVICE_ROLE_KEY is tried next since this app
// always has it. Stored as "iv.ciphertext" hex pairs. If no key material
// exists at all the encrypted copy is simply NULL - lookup by hash still
// works, the creator just cannot re-display that code from history (this is
// what "The code could not be recovered" means on the gifts page).
function giftCodeKeyMaterial(): string | null {
  const key = process.env.GIFT_CODE_KEY || process.env.SUPABASE_JWT_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY
  return key && key.length > 0 ? key : null
}

async function deriveAesKey(material: string): Promise<CryptoKey> {
  const digest = await (globalThis as any).crypto.subtle.digest("SHA-256", new TextEncoder().encode(material))
  return (globalThis as any).crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"])
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

async function encryptGiftCode(code: string): Promise<string | null> {
  const material = giftCodeKeyMaterial()
  const subtle = (globalThis as any)?.crypto?.subtle
  if (!material || !subtle) return null
  try {
    const key = await deriveAesKey(material)
    const iv = new Uint8Array(12)
    ;(globalThis as any).crypto.getRandomValues(iv)
    const cipher = await subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(code))
    return `${toHex(iv)}.${toHex(new Uint8Array(cipher))}`
  } catch (err) {
    console.error("[gifts] code encryption failed:", err)
    return null
  }
}

export async function decryptGiftCode(stored: string | null): Promise<string | null> {
  const material = giftCodeKeyMaterial()
  const subtle = (globalThis as any)?.crypto?.subtle
  if (!stored || !material || !subtle) return null
  try {
    const [ivHex, cipherHex] = stored.split(".")
    if (!ivHex || !cipherHex) return null
    const key = await deriveAesKey(material)
    const plain = await subtle.decrypt({ name: "AES-GCM", iv: fromHex(ivHex) }, key, fromHex(cipherHex))
    return new TextDecoder().decode(plain)
  } catch {
    return null
  }
}

// ── Attempt logging + rate limits ────────────────────────────────────────────
// gift_attempts is the rate limiter AND the audit log. Counting rows in a
// time window is not perfectly atomic under concurrency, but every check
// and redeem is additionally guarded server-side (PIN on create, atomic
// claim on redeem), so a burst that slips past the counter can never move
// money - it can only see a code check result.

export function ipFromRequest(req: { headers: { get(name: string): string | null } }): string | null {
  const fwd = req.headers.get("x-forwarded-for")
  if (!fwd) return null
  return fwd.split(",")[0]?.trim() || null
}

export async function logGiftAttempt(
  entry: { giftId?: string | null; codeHash?: string | null; userId?: string | null; ip?: string | null; deviceHash?: string | null; action: string; success?: boolean; detail?: string },
  nativeDB?: any,
): Promise<void> {
  try {
    await d1Query(
      `INSERT INTO gift_attempts (id, gift_id, code_hash, user_id, ip, device_hash, action, success, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(),
        entry.giftId ?? null,
        entry.codeHash ?? null,
        entry.userId ?? null,
        entry.ip ?? null,
        entry.deviceHash ?? null,
        entry.action,
        entry.success ? 1 : 0,
        entry.detail?.slice(0, 300) ?? null,
      ],
      nativeDB,
    )
  } catch (err) {
    // The audit/limit row must never break the flow it observes.
    console.error("[gifts] attempt log failed:", err)
  }
}

async function countAttempts(whereSql: string, params: unknown[], nativeDB?: any): Promise<number> {
  const r = await d1Query(`SELECT COUNT(*) AS n FROM gift_attempts WHERE ${whereSql}`, params, nativeDB)
  return Number(r.results?.[0]?.n ?? 0)
}

/** Wrong-code checks count toward a short lock. Returns true when currently locked. */
export async function isCodeCheckLocked(userId: string, nativeDB?: any): Promise<boolean> {
  const wrong = await countAttempts(
    `action = 'check_wrong' AND user_id = ? AND created_at > datetime('now', '-10 minutes')`,
    [userId],
    nativeDB,
  )
  return wrong >= 5
}

export const CODE_CHECK_MAX_PER_15MIN = 20
export const REDEEM_MAX_PER_HOUR = 10

export async function isCheckRateLimited(userId: string, ip: string | null, nativeDB?: any): Promise<boolean> {
  if (await isCodeCheckLocked(userId, nativeDB)) return true
  const byUser = await countAttempts(`action LIKE 'check%' AND user_id = ? AND created_at > datetime('now', '-15 minutes')`, [userId], nativeDB)
  if (byUser >= CODE_CHECK_MAX_PER_15MIN) return true
  if (ip) {
    const byIp = await countAttempts(`action LIKE 'check%' AND ip = ? AND created_at > datetime('now', '-15 minutes')`, [ip], nativeDB)
    if (byIp >= CODE_CHECK_MAX_PER_15MIN * 2) return true
  }
  return false
}

export async function isRedeemRateLimited(userId: string, ip: string | null, nativeDB?: any): Promise<boolean> {
  const byUser = await countAttempts(`action LIKE 'redeem%' AND user_id = ? AND created_at > datetime('now', '-60 minutes')`, [userId], nativeDB)
  if (byUser >= REDEEM_MAX_PER_HOUR) return true
  if (ip) {
    const byIp = await countAttempts(`action LIKE 'redeem%' AND ip = ? AND created_at > datetime('now', '-60 minutes')`, [ip], nativeDB)
    if (byIp >= REDEEM_MAX_PER_HOUR * 3) return true
  }
  return false
}

/** New accounts (under 7 days old) can redeem at most N codes per day. */
export async function isNewAccountRedeemLimited(userId: string, userCreatedAt: string, nativeDB?: any): Promise<boolean> {
  const createdMs = Date.parse(String(userCreatedAt).replace(" ", "T") + "Z")
  if (!Number.isFinite(createdMs) || Date.now() - createdMs >= 7 * 86_400_000) return false
  const limit = await getSettingNumber("gift_new_account_daily_redeem_limit", 3, nativeDB)
  const redeemedToday = await countAttempts(
    `action = 'redeem' AND success = 1 AND user_id = ? AND substr(created_at, 1, 10) = substr(datetime('now'), 1, 10)`,
    [userId],
    nativeDB,
  )
  return redeemedToday >= limit
}

/**
 * Fraud signal: the same device hash or IP that CREATED a gift redeeming it
 * on a different, brand-new account is the classic self-gift-to-launder
 * pattern. Best-effort: records an open fraud_flags row for admin review,
 * never blocks the redemption by itself.
 */
export async function flagSelfGiftPattern(
  redeemerUserId: string,
  redeemerCreatedAt: string,
  ip: string | null,
  deviceHash: string | null,
  giftId: string,
  nativeDB?: any,
): Promise<void> {
  try {
    const createdMs = Date.parse(String(redeemerCreatedAt).replace(" ", "T") + "Z")
    const isNewAccount = Number.isFinite(createdMs) && Date.now() - createdMs < 7 * 86_400_000
    if (!isNewAccount) return
    if (!ip && !deviceHash) return

    const matchCond = deviceHash && ip
      ? "(device_hash = ? OR ip = ?)"
      : deviceHash
        ? "device_hash = ?"
        : "ip = ?"
    const matchParams = deviceHash && ip ? [deviceHash, ip] : deviceHash ? [deviceHash] : [ip]
    const r = await d1Query(
      `SELECT DISTINCT ga.user_id FROM gift_attempts ga
        JOIN users u ON u.id = ga.user_id
        WHERE ga.action = 'create' AND ga.user_id != ? AND ${matchCond}
          AND ga.created_at > datetime('now', '-7 days')
        LIMIT 2`,
      [redeemerUserId, ...matchParams],
      nativeDB,
    )
    const creatorId = r.results?.[0]?.user_id
    if (!creatorId) return

    await d1Query(
      `INSERT INTO fraud_flags (id, user_id, related_transaction_id, reason, status, notes)
       VALUES (?, ?, ?, 'manual_review', 'open', ?)`,
      [
        randomUUID(),
        redeemerUserId,
        giftId,
        `Gift pattern: account created a gift and a different new account redeemed it from the same ${deviceHash ? "device" : "IP"} (gift ${giftId}). Review for self-gifting / laundering.`,
      ],
      nativeDB,
    )
  } catch (err) {
    console.error("[gifts] self-gift fraud flag failed:", err)
  }
}

// ── Create ───────────────────────────────────────────────────────────────────
export interface CreateGiftParams {
  creatorUserId: string
  creatorTier: "retail" | "reseller"
  type: GiftType
  transactionPin: string
  idempotencyKey?: string
  amountKobo?: number // airtime / wallet_fund / electricity
  networkOrBiller?: string | null // data network, cable biller, DISCO, exam body, airtime network (null = any)
  planCode?: string | null // data plan, cable package, meter type, exam PIN type
  planLabel?: string | null
  quantity?: number // exam PIN 1-5
  recipientPhone?: string | null
  sharedMessage?: string | null
  expectedPriceKobo?: number
  recipients?: number // shared code: how many accounts can redeem (1 = normal gift)
  ip?: string | null
  deviceHash?: string | null
}

export interface CreateGiftResult {
  success: boolean
  message?: string
  giftId?: string
  code?: string
  shareUrl?: string
  amountKobo?: number
  newBalanceKobo?: number
  expiresAt?: string
  requiresPriceConfirmation?: boolean
  actualPriceKobo?: number
}

function giftBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_SITE_URL || ""
  return raw.replace(/\/$/, "")
}

export function buildShareUrl(code: string): string {
  return `${giftBaseUrl()}/gift/redeem?code=${encodeURIComponent(code)}`
}

/**
 * Resolves the charge for a gift at creation time and locks it in:
 * plan-coded services go through lookupPrice (tier-aware), flexible services
 * (airtime, electricity, wallet_fund) apply their pricing policy fee. Throws
 * when no price is configured - the caller turns that into a user message.
 */
export async function resolveGiftCharge(
  params: { type: GiftType; networkOrBiller?: string | null; planCode?: string | null; amountKobo?: number; quantity?: number },
  tier: "retail" | "reseller",
  nativeDB?: any,
): Promise<{ chargeAmountKobo: number; baseAmountKobo: number; tierUsed: "retail" | "wholesale" }> {
  const quantity = params.type === "exam_pin" ? Math.max(1, Math.min(5, params.quantity ?? 1)) : 1
  const planCode = params.type === "electricity" ? (params.planCode === "postpaid" ? "postpaid" : "prepaid") : params.planCode ?? null

  if (params.type === "wallet_fund") {
    // A wallet fund gift carries no provider fee - what the creator pays is
    // exactly what the redeemer's wallet receives.
    const amount = Math.floor(params.amountKobo ?? 0)
    return { chargeAmountKobo: amount, baseAmountKobo: amount, tierUsed: tier === "reseller" ? "wholesale" : "retail" }
  }

  const pricing = await lookupPrice(
    // wallet_fund was already early-returned above; the remaining types are
    // all VTU service types (airtime, data, cable, electricity, exam_pin).
    params.type as any,
    params.networkOrBiller ?? "",
    planCode,
    tier,
    params.type === "airtime" || params.type === "electricity" ? Math.floor(params.amountKobo ?? 0) : undefined,
    nativeDB,
  )
  if (!pricing.found) throw new Error("NO_PRICE_CONFIGURED")

  return {
    chargeAmountKobo: pricing.chargeAmountKobo * quantity,
    baseAmountKobo: pricing.baseAmountKobo * quantity,
    tierUsed: pricing.tierUsed,
  }
}

export async function createGift(params: CreateGiftParams, nativeDB?: any): Promise<CreateGiftResult> {
  if (!GIFT_TYPES.includes(params.type)) {
    return { success: false, message: "Choose what kind of gift to send." }
  }
  if (!(await isGiftTypeEnabled(params.type, nativeDB))) {
    return { success: false, message: "This kind of gift is currently unavailable. Please try again later." }
  }

  // Daily creation limits, per account tier.
  const limit = await getSettingNumber(
    params.creatorTier === "reseller" ? "gift_daily_create_limit_reseller" : "gift_daily_create_limit_retail",
    params.creatorTier === "reseller" ? 50 : 10,
    nativeDB,
  )
  const createdToday = await countAttempts(
    `action = 'create' AND success = 1 AND user_id = ? AND substr(created_at, 1, 10) = substr(datetime('now'), 1, 10)`,
    [params.creatorUserId],
    nativeDB,
  )
  if (createdToday >= limit) {
    return { success: false, message: `You have reached today's limit of ${limit} gifts. Please try again tomorrow.` }
  }

  // Resolve + lock the price BEFORE touching the wallet.
  let chargeAmountKobo: number
  let baseAmountKobo: number
  try {
    const charge = await resolveGiftCharge(params, params.creatorTier, nativeDB)
    chargeAmountKobo = charge.chargeAmountKobo
    baseAmountKobo = charge.baseAmountKobo
  } catch (err) {
    if (err instanceof Error && err.message === "NO_PRICE_CONFIGURED") {
      return { success: false, message: "No price is configured for this selection yet. Please contact support." }
    }
    throw err
  }
  if (!Number.isInteger(chargeAmountKobo) || chargeAmountKobo <= 0) {
    return { success: false, message: "Enter a valid gift amount." }
  }

  // Shared code: one code for several people. Total charge = unit x people.
  const recipients = Math.floor(Number(params.recipients ?? 1)) || 1
  const unitChargeKobo = chargeAmountKobo
  if (recipients < 1) return { success: false, message: "Enter how many people can redeem this gift." }
  if (recipients > 1) {
    if (!SHARED_TYPES.includes(params.type)) {
      return { success: false, message: "This kind of gift cannot be shared with several people. Use bulk codes instead." }
    }
    if (!(await isFeatureEnabled("service_gift_shared", nativeDB))) {
      return { success: false, message: "Shared gift codes are currently unavailable. Please try again later." }
    }
    const maxRecipients = await getSettingNumber(
      params.creatorTier === "reseller" ? "gift_shared_max_recipients_reseller" : "gift_shared_max_recipients_retail",
      params.creatorTier === "reseller" ? 100 : 20,
      nativeDB,
    )
    if (recipients > maxRecipients) {
      return { success: false, message: `One shared code can be redeemed by at most ${maxRecipients} people.` }
    }
    chargeAmountKobo = unitChargeKobo * recipients
  }

  // expectedPriceKobo confirmation: the price the create page showed.
  if (params.expectedPriceKobo !== undefined && params.expectedPriceKobo !== chargeAmountKobo) {
    return {
      success: false,
      message: "This gift's price has changed since you loaded the page. Please confirm the new price to continue.",
      requiresPriceConfirmation: true,
      actualPriceKobo: chargeAmountKobo,
    }
  }

  // Per-type validation.
  const quantity = params.type === "exam_pin" ? Math.max(1, Math.min(5, params.quantity ?? 1)) : 1
  if (params.type === "airtime") {
    const min = await getSettingNumber("gift_airtime_min_kobo", 50000, nativeDB)
    const max = await getSettingNumber("gift_airtime_max_kobo", 50000000, nativeDB)
    if (!Number.isInteger(params.amountKobo) || (params.amountKobo as number) < min || (params.amountKobo as number) > max) {
      return { success: false, message: `Airtime gifts must be between ₦${(min / 100).toLocaleString()} and ₦${(max / 100).toLocaleString()}.` }
    }
  }
  if (params.type === "wallet_fund" && (!Number.isInteger(params.amountKobo) || (params.amountKobo as number) < 10000)) {
    return { success: false, message: "Wallet fund gifts must be at least ₦100." }
  }
  if (params.type === "data" && !params.networkOrBiller) {
    return { success: false, message: "Choose the network for this data gift." }
  }
  if (params.type === "data" && !params.planCode) {
    return { success: false, message: "Choose the data plan for this gift." }
  }
  if (params.type === "cable" && !params.networkOrBiller) {
    return { success: false, message: "Choose the cable provider for this gift." }
  }
  if (params.type === "cable" && !params.planCode) {
    return { success: false, message: "Choose the cable package for this gift." }
  }
  if (params.type === "electricity" && !params.networkOrBiller) {
    return { success: false, message: "Choose the electricity distributor for this gift." }
  }
  if (params.type === "exam_pin" && !params.networkOrBiller) {
    return { success: false, message: "Choose the exam body for this gift." }
  }

  // PIN.
  const creatorResult = await d1Query("SELECT transaction_pin_hash, phone, status FROM users WHERE id = ?", [params.creatorUserId], nativeDB)
  const creator = creatorResult.results?.[0]
  if (!creator) return { success: false, message: "Account not found" }
  if (creator.status !== "active") return { success: false, message: "Your account cannot create gifts. Please contact support." }
  if (await isNumberBlocked(creator.phone, nativeDB)) {
    return { success: false, message: "Purchases are disabled on this account. Please contact support." }
  }
  if (!creator.transaction_pin_hash) return { success: false, message: "Please set a transaction PIN before creating gifts" }
  const pinCheck = await checkPinWithLimit(params.creatorUserId, params.transactionPin, creator.transaction_pin_hash, nativeDB)
  if (!pinCheck.ok) return { success: false, message: pinCheck.message }

  // Idempotency: the client's key IS the gift id, SCOPED TO THIS CREATOR
  // (a key is only ever comparable against your own gifts - another
  // account's key cannot resolve to their gift, let alone reveal its code).
  // A retry with the same key inserts nothing new (PRIMARY KEY) and the
  // existing gift is returned.
  const idemPart = params.idempotencyKey ? normalizeGiftCode(params.idempotencyKey).toLowerCase().slice(0, 32) : ""
  const deterministicId = idemPart ? `gift_${params.creatorUserId.slice(0, 8)}_${idemPart}` : ""
  const existing = deterministicId
    ? await d1Query("SELECT id, creator_user_id, status, amount_kobo, expires_at FROM gifts WHERE id = ?", [deterministicId], nativeDB)
    : { results: [] as any[] }
  const priorGift = existing.results?.[0]
  if (priorGift && priorGift.creator_user_id === params.creatorUserId) {
    // The first attempt may still be mid-debit; report what exists. A
    // 'pending_payment' row means the earlier attempt has not finished the
    // debit yet - tell the caller to check again shortly rather than
    // issuing a second code for the same intent.
    if (priorGift.status === "pending_payment") {
      return { success: false, message: "Your previous attempt is still being processed. Please wait a moment and check My Gifts." }
    }
    const code = await decryptGiftCode(
      (await d1Query("SELECT code_encrypted FROM gifts WHERE id = ?", [deterministicId], nativeDB)).results?.[0]?.code_encrypted ?? null,
    )
    return {
      success: priorGift.status === "active",
      message: priorGift.status === "active" ? "Gift already created." : `This gift is ${priorGift.status}.`,
      giftId: deterministicId,
      code: priorGift.status === "active" ? code ?? undefined : undefined,
      shareUrl: priorGift.status === "active" && code ? buildShareUrl(code) : undefined,
      amountKobo: priorGift.amount_kobo as number,
      expiresAt: priorGift.expires_at as string,
    }
  }
  // Same id but a different creator (or a pending row owned by someone
  // else): fall through with a fresh random id so this creator gets their
  // own gift - never an echo of somebody else's.
  const giftId = priorGift ? randomUUID() : deterministicId || randomUUID()

  const code = generateGiftCode()
  const codeHash = await sha256Hex(normalizeGiftCode(code))
  const codeEncrypted = await encryptGiftCode(code)
  const expiryDays = await getSettingNumber("gift_expiry_days", 30, nativeDB)
  const expiresAt = new Date(Date.now() + expiryDays * 86_400_000).toISOString().slice(0, 19).replace("T", " ")
  const storedPlanCode = params.type === "electricity" ? (params.planCode === "postpaid" ? "postpaid" : "prepaid") : params.planCode ?? null

  // STEP 1 - claim the gift row as 'pending_payment'. No code is returned
  // to anyone until STEP 3 succeeds.
  try {
    await d1Query(
      `INSERT INTO gifts
        (id, code_hash, code_encrypted, type, creator_user_id, status, amount_kobo, base_amount_kobo,
         network_or_biller, plan_code, plan_label, quantity, recipient_phone, shared_message, reference, expires_at)
       VALUES (?, ?, ?, ?, ?, 'pending_payment', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        giftId,
        codeHash,
        codeEncrypted,
        params.type,
        params.creatorUserId,
        chargeAmountKobo,
        baseAmountKobo,
        params.networkOrBiller ?? null,
        storedPlanCode,
        params.planLabel ?? null,
        quantity,
        params.recipientPhone ?? null,
        params.sharedMessage?.trim() ? params.sharedMessage.trim().slice(0, 140) : null,
        `ZPGIFT-${giftId}`,
        expiresAt,
      ],
      nativeDB,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/unique|constraint/i.test(msg)) {
      return { success: false, message: "Your previous attempt is still being processed. Please wait a moment and check My Gifts." }
    }
    throw err
  }

  if (recipients > 1) {
    try {
      await d1Query(
        `INSERT INTO gift_shared (gift_id, max_redemptions, unit_charge_kobo) VALUES (?, ?, ?)`,
        [giftId, recipients, unitChargeKobo],
        nativeDB,
      )
    } catch (err) {
      await d1Query("DELETE FROM gifts WHERE id = ? AND status = 'pending_payment'", [giftId], nativeDB).catch(() => {})
      throw err
    }
  }

  // STEP 2 - debit the creator. The UNIQUE reference ZPGIFT-<giftId> makes
  // any retry an idempotent no-op, so double taps never double charge.
  const debit = await debitWallet(
    {
      userId: params.creatorUserId,
      amountKobo: chargeAmountKobo,
      type: "gift_create",
      reference: `ZPGIFT-${giftId}`,
      metadata: { kind: "gift_create", giftId, giftType: params.type, recipients },
    },
    nativeDB,
  )

  if (!debit.success) {
    // STEP 2 FAILED (insufficient balance): delete the claim. No code was
    // ever issued, nothing is owed to anyone.
    await d1Query("DELETE FROM gift_shared WHERE gift_id = ?", [giftId], nativeDB).catch(() => {})
    await d1Query("DELETE FROM gifts WHERE id = ? AND status = 'pending_payment'", [giftId], nativeDB).catch((cleanupErr) =>
      console.error("[gifts] failed to release pending gift claim:", giftId, cleanupErr),
    )
    return { success: false, message: debit.message ?? "You do not have enough wallet balance for this gift. Fund your wallet and try again." }
  }

  // STEP 3 - activate. Only now does the code exist.
  await d1Query(
    `UPDATE gifts SET status = 'active', updated_at = datetime('now') WHERE id = ? AND status = 'pending_payment'`,
    [giftId],
    nativeDB,
  )

  await logGiftAttempt(
    { giftId, codeHash, userId: params.creatorUserId, ip: params.ip, deviceHash: params.deviceHash, action: "create", success: true, detail: params.type },
    nativeDB,
  )

  return {
    success: true,
    message: "Gift created. Share the code or link with whoever you want to receive it.",
    giftId,
    code,
    shareUrl: buildShareUrl(code),
    amountKobo: chargeAmountKobo,
    newBalanceKobo: debit.newBalanceKobo,
    expiresAt,
  }
}

// ── Shared codes (one code, several people) ────────────────────────────────
// Gift types that can be shared. Electricity targets one meter and exam PINs
// carry their own quantity rule, so both stay single-recipient.
export const SHARED_TYPES: GiftType[] = ["airtime", "data", "wallet_fund", "cable"]

export async function getSharedMeta(giftId: string, nativeDB?: any): Promise<{ max: number; unitKobo: number } | null> {
  const row = (await d1Query("SELECT max_redemptions, unit_charge_kobo FROM gift_shared WHERE gift_id = ?", [giftId], nativeDB)).results?.[0]
  if (!row) return null
  return { max: Number(row.max_redemptions), unitKobo: Number(row.unit_charge_kobo) }
}

/** Slots taken (in progress or delivered). Always derived from the rows. */
export async function sharedUsedCount(giftId: string, nativeDB?: any): Promise<number> {
  const row = (
    await d1Query("SELECT COUNT(*) AS n FROM gift_redemptions WHERE gift_id = ? AND status IN ('claiming', 'done')", [giftId], nativeDB)
  ).results?.[0]
  return Number(row?.n ?? 0)
}

async function sharedDoneCount(giftId: string, nativeDB?: any): Promise<number> {
  const row = (await d1Query("SELECT COUNT(*) AS n FROM gift_redemptions WHERE gift_id = ? AND status = 'done'", [giftId], nativeDB)).results?.[0]
  return Number(row?.n ?? 0)
}

/**
 * Takes one slot of a shared gift for this account. ONE guarded INSERT ...
 * SELECT decides: the row is only inserted when a slot is free and the gift is
 * active and unexpired, and UNIQUE(gift_id, redeemer_user_id) stops a second
 * redemption by the same account. The outcome is verified by re-reading.
 */
async function claimSharedSlot(
  gift: { id: string; creator_user_id: string; status: string; expires_at: string },
  redeemerUserId: string,
  nativeDB?: any,
): Promise<{ outcome: GiftClaimOutcome; gift?: any }> {
  if (String(gift.creator_user_id) === String(redeemerUserId)) return { outcome: "own_gift" }
  if (gift.status === "redeemed") return { outcome: "fully_redeemed" }
  if (gift.status === "cancelled") return { outcome: "not_active" }
  if (gift.status === "expired" || String(gift.expires_at) <= new Date().toISOString().slice(0, 19).replace("T", " ")) {
    return { outcome: "expired" }
  }
  if (gift.status !== "active") return { outcome: "not_active" }

  const mine = (
    await d1Query("SELECT id FROM gift_redemptions WHERE gift_id = ? AND redeemer_user_id = ?", [gift.id, redeemerUserId], nativeDB)
  ).results?.[0]
  if (mine) return { outcome: "already_redeemed_by_you" }

  const redemptionId = randomUUID()
  try {
    await d1Query(
      `INSERT INTO gift_redemptions (id, gift_id, redeemer_user_id, status)
       SELECT ?, ?, ?, 'claiming'
        WHERE (SELECT COUNT(*) FROM gift_redemptions WHERE gift_id = ? AND status IN ('claiming', 'done'))
              < (SELECT max_redemptions FROM gift_shared WHERE gift_id = ?)
          AND EXISTS (SELECT 1 FROM gifts WHERE id = ? AND status = 'active' AND expires_at > datetime('now'))`,
      [redemptionId, gift.id, redeemerUserId, gift.id, gift.id, gift.id],
      nativeDB,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/unique|constraint/i.test(msg)) return { outcome: "already_redeemed_by_you" }
    throw err
  }

  const landed = (await d1Query("SELECT id FROM gift_redemptions WHERE id = ?", [redemptionId], nativeDB)).results?.[0]
  if (!landed) {
    const after = (await d1Query("SELECT status, expires_at FROM gifts WHERE id = ?", [gift.id], nativeDB)).results?.[0]
    if (!after) return { outcome: "not_found" }
    if (after.status === "expired") return { outcome: "expired" }
    if (after.status !== "active") return { outcome: "not_active" }
    return { outcome: "fully_redeemed" }
  }

  const full = (await d1Query("SELECT * FROM gifts WHERE id = ?", [gift.id], nativeDB)).results?.[0]
  return { outcome: "claimed", gift: { ...full, redemption_id: redemptionId, shared: true } }
}

/** Frees this account's slot (delivery failed). Refunds the creator if the gift already ended. */
async function releaseSharedSlot(giftId: string, redeemerUserId: string, detail: string, nativeDB?: any): Promise<void> {
  const row = (
    await d1Query(
      `SELECT r.id, g.status AS gift_status, g.creator_user_id, s.unit_charge_kobo
         FROM gift_redemptions r
         JOIN gifts g ON g.id = r.gift_id
         JOIN gift_shared s ON s.gift_id = r.gift_id
        WHERE r.gift_id = ? AND r.redeemer_user_id = ? AND r.status = 'claiming'`,
      [giftId, redeemerUserId],
      nativeDB,
    )
  ).results?.[0]
  if (!row) return
  await d1Query("DELETE FROM gift_redemptions WHERE id = ? AND status = 'claiming'", [row.id], nativeDB)
  await logGiftAttempt({ giftId, userId: redeemerUserId, action: "redeem_fail", success: false, detail: `slot released: ${detail}`.slice(0, 200) }, nativeDB).catch(() => {})
  await refundFreedSlotIfEnded(row, nativeDB)
}

async function refundFreedSlotIfEnded(
  row: { id: unknown; gift_status: unknown; creator_user_id: unknown; unit_charge_kobo: unknown },
  nativeDB?: any,
): Promise<void> {
  if (row.gift_status !== "expired" && row.gift_status !== "cancelled") return
  await creditWallet(
    {
      userId: row.creator_user_id as string,
      amountKobo: Number(row.unit_charge_kobo),
      type: "gift_refund",
      reference: `ZPGIFTREFSLOT-${row.id}`,
      metadata: { kind: "gift_refund", reason: "slot_freed_after_end", redemptionId: row.id },
    },
    nativeDB,
  ).catch((err) => console.error("[gifts] freed slot refund failed:", row.id, err))
}

/** Marks one shared redemption delivered; the gift flips to 'redeemed' once every slot is done. */
export async function completeSharedRedemption(giftId: string, redeemerUserId: string, orderId: string | null, nativeDB?: any): Promise<void> {
  await d1Query(
    `UPDATE gift_redemptions SET status = 'done', order_id = ?, updated_at = datetime('now')
      WHERE gift_id = ? AND redeemer_user_id = ? AND status IN ('claiming', 'done')`,
    [orderId, giftId, redeemerUserId],
    nativeDB,
  )
  await d1Query(
    `UPDATE gifts
        SET status = 'redeemed', redeemed_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ? AND status = 'active'
        AND (SELECT COUNT(*) FROM gift_redemptions WHERE gift_id = gifts.id AND status = 'done')
            >= (SELECT max_redemptions FROM gift_shared WHERE gift_id = gifts.id)`,
    [giftId],
    nativeDB,
  )
}

/** Release a claim for either kind of gift. */
export async function releaseClaimForGift(giftId: string, redeemerUserId: string, detail: string, nativeDB?: any): Promise<void> {
  if (await getSharedMeta(giftId, nativeDB)) return releaseSharedSlot(giftId, redeemerUserId, detail, nativeDB)
  return releaseGiftClaim(giftId, detail, nativeDB)
}

/** Finish a redemption for either kind of gift. */
export async function finishGiftRedemption(giftId: string, redeemerUserId: string, orderId: string | null, nativeDB?: any): Promise<void> {
  if (await getSharedMeta(giftId, nativeDB)) return completeSharedRedemption(giftId, redeemerUserId, orderId, nativeDB)
  return markGiftRedeemed(giftId, orderId, nativeDB)
}

/** Records the fulfillment order against the claim before the provider is called. */
export async function linkGiftOrder(giftId: string, redeemerUserId: string, orderId: string, nativeDB?: any): Promise<void> {
  if (await getSharedMeta(giftId, nativeDB)) {
    await d1Query(
      `UPDATE gift_redemptions SET order_id = ?, updated_at = datetime('now') WHERE gift_id = ? AND redeemer_user_id = ? AND status = 'claiming'`,
      [orderId, giftId, redeemerUserId],
      nativeDB,
    )
    return
  }
  await d1Query(`UPDATE gifts SET last_order_id = ?, updated_at = datetime('now') WHERE id = ? AND status = 'redeeming'`, [orderId, giftId], nativeDB)
}

/** True when this account currently holds the claim on the gift. */
export async function holdsGiftClaim(gift: { id: unknown; status: unknown; redeemer_user_id: unknown }, redeemerUserId: string, nativeDB?: any): Promise<boolean> {
  if (await getSharedMeta(String(gift.id), nativeDB)) {
    const row = (
      await d1Query(`SELECT id FROM gift_redemptions WHERE gift_id = ? AND redeemer_user_id = ? AND status = 'claiming'`, [gift.id, redeemerUserId], nativeDB)
    ).results?.[0]
    return Boolean(row)
  }
  return gift.status === "redeeming" && gift.redeemer_user_id === redeemerUserId
}

/** Claim entry point used by the redeem route: shared slot or single claim. */
export async function claimGift(rawCode: string, redeemerUserId: string, nativeDB?: any): Promise<{ outcome: GiftClaimOutcome; gift?: any }> {
  const codeHash = await sha256Hex(normalizeGiftCode(rawCode))
  const row = (
    await d1Query("SELECT id, creator_user_id, status, expires_at FROM gifts WHERE code_hash = ?", [codeHash], nativeDB)
  ).results?.[0]
  if (!row) return { outcome: "not_found" }
  if (await getSharedMeta(row.id as string, nativeDB)) {
    return claimSharedSlot(row as any, redeemerUserId, nativeDB)
  }
  return claimGiftForRedemption(rawCode, redeemerUserId, nativeDB)
}

// ── Check (step 1 of redeem) ────────────────────────────────────────────────
export interface GiftCheckResult {
  found: boolean
  status: "active" | "redeemed" | "expired" | "cancelled" | "redeeming"
  type?: GiftType
  typeLabel?: string
  networkOrBiller?: string | null
  planLabel?: string | null
  amountLabel?: string
  quantity?: number
  sharedMessage?: string | null
  expiresAt?: string
  code?: string // normalized code echoed back on failure so the UI can show what was typed
  isShared?: boolean
  maxRedemptions?: number
  slotsLeft?: number
  alreadyRedeemedByYou?: boolean
  isCreator?: boolean
}

// Per-status wording for the check endpoint lives in
// app/api/gifts/check/route.ts - the single place user-facing gift status
// messages are composed.

/**
 * Step 1 of redemption: what is this code and can it be claimed? Never
 * returns the creator's identity - a code holder learns the gift, not the
 * giver. Pass checkOnly=false (default) to also log the attempt; wrong codes
 * count toward the check lock.
 */
export async function checkGift(
  rawCode: string,
  checkerUserId: string | null,
  ip?: string | null,
  deviceHash?: string | null,
  nativeDB?: any,
): Promise<GiftCheckResult> {
  const code = normalizeGiftCode(rawCode)
  if (code.length < 8) {
    return { found: false, status: "active", code }
  }
  const codeHash = await sha256Hex(code)

  const result = await d1Query(
    `SELECT id, type, status, network_or_biller, plan_label, amount_kobo, base_amount_kobo, quantity, shared_message, expires_at, creator_user_id
       FROM gifts WHERE code_hash = ?`,
    [codeHash],
    nativeDB,
  )
  const gift = result.results?.[0]

  if (!gift) {
    await logGiftAttempt({ codeHash, userId: checkerUserId, ip, deviceHash, action: "check_wrong", success: false }, nativeDB)
    return { found: false, status: "active", code }
  }

  const status = gift.status as GiftCheckResult["status"]
  const shared: GiftCheckResult = {
    found: true,
    status,
    type: gift.type as GiftType,
    typeLabel: GIFT_TYPE_LABELS[gift.type as GiftType] ?? (gift.type as string),
    networkOrBiller: (gift.network_or_biller as string | null) ?? null,
    planLabel: (gift.plan_label as string | null) ?? null,
    quantity: (gift.quantity as number) ?? 1,
    sharedMessage: (gift.shared_message as string | null) ?? null,
    expiresAt: gift.expires_at as string,
    code,
  }
  // Amount shown to the redeemer is the VALUE of the gift (what the provider
  // receives or what lands in the wallet), not what the creator paid.
  const valueKobo = Number(gift.base_amount_kobo) > 0 ? Number(gift.base_amount_kobo) : Number(gift.amount_kobo)
  shared.amountLabel = `₦${(valueKobo / 100).toLocaleString()}${shared.type === "exam_pin" && (shared.quantity ?? 1) > 1 ? ` x ${shared.quantity}` : ""}`

  const sharedMeta = await getSharedMeta(gift.id as string, nativeDB)
  if (sharedMeta) {
    const used = await sharedUsedCount(gift.id as string, nativeDB)
    shared.isShared = true
    shared.maxRedemptions = sharedMeta.max
    shared.slotsLeft = Math.max(0, sharedMeta.max - used)
    if (checkerUserId) {
      shared.isCreator = String(gift.creator_user_id) === String(checkerUserId)
      const mine = (
        await d1Query("SELECT id FROM gift_redemptions WHERE gift_id = ? AND redeemer_user_id = ?", [gift.id, checkerUserId], nativeDB)
      ).results?.[0]
      shared.alreadyRedeemedByYou = Boolean(mine)
    }
    if (status === "active" && shared.slotsLeft <= 0) return { ...shared, status: "redeemed" }
  }

  if (status === "active" && String(gift.expires_at) <= new Date().toISOString().slice(0, 19).replace("T", " ")) {
    return { ...shared, status: "expired" }
  }
  if (status !== "active") {
    await logGiftAttempt({ giftId: gift.id as string, codeHash, userId: checkerUserId, ip, deviceHash, action: "check", success: false, detail: status }, nativeDB)
    return shared
  }

  await logGiftAttempt({ giftId: gift.id as string, codeHash, userId: checkerUserId, ip, deviceHash, action: "check", success: true }, nativeDB)
  return shared
}

// ── Claim (atomic) ───────────────────────────────────────────────────────────
export type GiftClaimOutcome = "claimed" | "not_found" | "not_active" | "expired" | "already_redeemed" | "fully_redeemed" | "already_redeemed_by_you" | "own_gift"

/**
 * Atomically flips an active, unexpired gift to 'redeeming'. Zero rows
 * changed means somebody else claimed it first - the caller must NOT
 * fulfill. The redeemer identity rides the claim so the history badge and
 * reopen path know who holds it.
 */
export async function claimGiftForRedemption(
  rawCode: string,
  redeemerUserId: string,
  nativeDB?: any,
): Promise<{ outcome: GiftClaimOutcome; gift?: any }> {
  const code = normalizeGiftCode(rawCode)
  const codeHash = await sha256Hex(code)

  const preflight = await d1Query("SELECT id, status, expires_at FROM gifts WHERE code_hash = ?", [codeHash], nativeDB)
  const pre = preflight.results?.[0]
  if (!pre) return { outcome: "not_found" }
  if (pre.status === "redeemed") return { outcome: "already_redeemed" }
  if (pre.status === "cancelled") return { outcome: "not_active" }
  if (pre.status === "expired" || String(pre.expires_at) <= new Date().toISOString().slice(0, 19).replace("T", " ")) {
    return { outcome: "expired" }
  }

  // THE atomic claim. One statement, guarded: whoever's UPDATE matches a
  // row owns the redemption; everyone else matches zero rows.
  await d1Query(
    `UPDATE gifts
        SET status = 'redeeming', redeemer_user_id = ?, updated_at = datetime('now')
      WHERE code_hash = ? AND status = 'active' AND expires_at > datetime('now')`,
    [redeemerUserId, codeHash],
    nativeDB,
  )
  // d1Query returns no row count for UPDATE, so never infer the outcome from
  // claim.results. Re-read the row and check who holds the claim: the guarded
  // UPDATE above can only have matched for one caller, and that caller's id
  // is now stored in redeemer_user_id.
  const gift = (await d1Query("SELECT * FROM gifts WHERE code_hash = ?", [codeHash], nativeDB)).results?.[0]
  if (!gift) return { outcome: "not_found" }
  if (gift.status === "redeeming" && String(gift.redeemer_user_id) === String(redeemerUserId)) {
    return { outcome: "claimed", gift }
  }
  if (gift.status === "redeeming" || gift.status === "redeemed") return { outcome: "already_redeemed" }
  if (gift.status === "expired") return { outcome: "expired" }
  return { outcome: "not_active" }
}

/**
 * Releases a 'redeeming' claim back to 'active' (provider failure, crash
 * recovery). No refund to anyone: the creator's money stays in the gift and
 * somebody can redeem it again.
 */
export async function releaseGiftClaim(giftId: string, detail: string, nativeDB?: any): Promise<void> {
  await d1Query(
    `UPDATE gifts
        SET status = 'active', redeemer_user_id = NULL, last_order_id = NULL,
            cancel_reason = ?, updated_at = datetime('now')
      WHERE id = ? AND status = 'redeeming'`,
    [`Redeem attempt released: ${detail}`.slice(0, 200), giftId],
    nativeDB,
  )
}

/**
 * Marks a gift redeemed after the provider accepted the order. For
 * wallet_fund gifts the redeemer's credit has its own UNIQUE reference
 * (ZPGIFTRD-<giftId>), so this is safe to call twice.
 */
export async function markGiftRedeemed(giftId: string, orderId: string | null, nativeDB?: any): Promise<void> {
  await d1Query(
    `UPDATE gifts
        SET status = 'redeemed', redeemed_at = datetime('now'), last_order_id = ?, updated_at = datetime('now')
      WHERE id = ? AND status IN ('redeeming', 'redeemed')`,
    [orderId, giftId],
    nativeDB,
  )
}

/**
 * Credits a wallet-fund gift to the redeemer's own wallet. Idempotent via
 * the UNIQUE ZPGIFTRD-<giftId> reference: a retry can never double credit.
 * The credit type 'gift_redeem' is spend-only (see withdrawals.ts).
 */
export async function creditWalletFundGift(
  redeemerUserId: string,
  giftId: string,
  amountKobo: number,
  nativeDB?: any,
): Promise<void> {
  const sharedGift = await getSharedMeta(giftId, nativeDB)
  await creditWallet(
    {
      userId: redeemerUserId,
      amountKobo,
      type: "gift_redeem",
      // Shared codes pay once per redeemer, so the reference carries the account.
      reference: sharedGift ? `ZPGIFTRD-${giftId}-${redeemerUserId}` : `ZPGIFTRD-${giftId}`,
      metadata: { kind: "gift_redeem", giftId },
    },
    nativeDB,
  )
}

// ── Cancel (creator) ─────────────────────────────────────────────────────────
/**
 * Cancels one active gift and refunds the creator in full. The refund
 * reference ZPGIFTREF-<giftId> is UNIQUE on the gift row AND in the wallet
 * ledger, so a cancel racing the expiry cron (or a double tap) can only
 * ever pay out once: the loser's UPDATE matches zero rows.
 */
export async function cancelGiftByCreator(
  giftId: string,
  creatorUserId: string,
  nativeDB?: any,
): Promise<{ success: boolean; message: string }> {
  const gift = (await d1Query("SELECT * FROM gifts WHERE id = ? AND creator_user_id = ?", [giftId, creatorUserId], nativeDB)).results?.[0]
  if (!gift) return { success: false, message: "Gift not found." }
  if (gift.status === "pending_payment") return { success: false, message: "This gift is still being processed. Please try again in a moment." }
  if (gift.status === "redeemed" || gift.status === "redeeming") return { success: false, message: "This gift has already been redeemed, so it can no longer be cancelled." }
  const sharedMeta = await getSharedMeta(giftId, nativeDB)
  if (gift.status === "cancelled") return { success: false, message: "This gift was already cancelled." }
  if (gift.status === "expired") return { success: false, message: "This gift already expired and the refund is on its way to your wallet." }

  // Claim the cancel: only one caller flips active -> cancelled.
  await d1Query(
    `UPDATE gifts
        SET status = 'cancelled', cancelled_at = datetime('now'), refund_reference = ?, cancel_reason = 'Cancelled by creator', updated_at = datetime('now')
      WHERE id = ? AND status = 'active'`,
    [`ZPGIFTREF-${giftId}`, giftId],
    nativeDB,
  )
  // The native binding returns no meta for UPDATE; verify by re-reading.
  const after = (await d1Query("SELECT status, refund_reference, amount_kobo, creator_user_id FROM gifts WHERE id = ?", [giftId], nativeDB)).results?.[0]
  if (!after || after.status !== "cancelled") {
    return { success: false, message: "This gift can no longer be cancelled." }
  }

  // Shared code: only the slots nobody took are refunded. The status flip
  // above already stops new claims, so the count is final here.
  let refundKobo = after.amount_kobo as number
  if (sharedMeta) {
    const used = await sharedUsedCount(giftId, nativeDB)
    refundKobo = sharedMeta.unitKobo * Math.max(0, sharedMeta.max - used)
  }

  if (refundKobo > 0) await creditWallet(
    {
      userId: creatorUserId,
      amountKobo: refundKobo,
      type: "gift_refund",
      reference: `ZPGIFTREF-${giftId}`,
      metadata: { kind: "gift_refund", giftId, reason: "cancelled" },
    },
    nativeDB,
  ).catch(async (err) => {
    // The refund must not be lost: revert the cancel so the expiry cron (or
    // a retry) can pick the gift up again.
    await d1Query(
      `UPDATE gifts SET status = 'active', cancelled_at = NULL, refund_reference = NULL, updated_at = datetime('now')
        WHERE id = ? AND status = 'cancelled'`,
      [giftId],
      nativeDB,
    ).catch(() => {})
    throw err
  })

  await d1Query(
    `UPDATE gifts SET refunded_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ? AND status = 'cancelled' AND refunded_at IS NULL`,
    [giftId],
    nativeDB,
  ).catch(() => {})

  return {
    success: true,
    message: refundKobo > 0
      ? `Gift cancelled. ₦${(refundKobo / 100).toLocaleString()} has been returned to your wallet.`
      : "Gift cancelled. Every slot was already taken, so there is nothing to refund.",
  }
}

// ── Expiry (cron) ────────────────────────────────────────────────────────────
/**
 * Expires every active gift whose time is up and refunds the creator.
 * Returns how many gifts were refunded. Also recovers gifts stuck in
 * 'redeeming' whose fulfillment order is terminal-failed (reopen) or
 * terminal-success (mark redeemed) - a crash between claim and finalize
 * would otherwise strand them.
 */
export async function runGiftExpiry(nativeDB?: any): Promise<{ expired: number; recovered: number }> {
  const now = new Date().toISOString().slice(0, 19).replace("T", " ")

  // 1. Recover stranded 'redeeming' claims (crash between claim and finalize).
  const stranded = await d1Query(
    `SELECT g.id, g.last_order_id, o.status AS order_status
       FROM gifts g LEFT JOIN vtu_orders o ON o.id = g.last_order_id
      WHERE g.status = 'redeeming' AND datetime(g.updated_at) <= datetime('now', '-30 minutes')
      LIMIT 50`,
    [],
    nativeDB,
  )
  let recovered = 0
  for (const row of stranded.results ?? []) {
    if (row.order_status === "failed") {
      await releaseGiftClaim(row.id as string, "fulfillment failed (recovered by expiry sweep)", nativeDB)
      recovered++
    } else if (row.order_status === "success" || row.order_status === "refunded") {
      await markGiftRedeemed(row.id as string, (row.last_order_id as string) ?? null, nativeDB)
      recovered++
    } else if (!row.last_order_id) {
      // Claimed but the fulfillment order was never created.
      await releaseGiftClaim(row.id as string, "fulfillment never started (recovered by expiry sweep)", nativeDB)
      recovered++
    }
    // order_status 'pending' or NULL-with-order: reconciliation still owns it.
  }

  // 1b. Recover shared redemptions stranded in 'claiming'.
  const strandedShared = await d1Query(
    `SELECT r.gift_id, r.redeemer_user_id, r.order_id, o.status AS order_status
       FROM gift_redemptions r LEFT JOIN vtu_orders o ON o.id = r.order_id
      WHERE r.status = 'claiming' AND datetime(r.updated_at) <= datetime('now', '-30 minutes')
      LIMIT 50`,
    [],
    nativeDB,
  )
  for (const row of strandedShared.results ?? []) {
    const gid = row.gift_id as string
    const uid = row.redeemer_user_id as string
    if (row.order_status === "failed" || !row.order_id) {
      await releaseSharedSlot(gid, uid, "fulfillment failed or never started (recovered by expiry sweep)", nativeDB)
      recovered++
    } else if (row.order_status === "success" || row.order_status === "refunded") {
      await completeSharedRedemption(gid, uid, row.order_id as string, nativeDB)
      recovered++
    }
  }

  // 2. Expire + refund, one gift at a time. The refund reference is UNIQUE,
  //    so a rerun after a partial batch can never pay anyone twice.
  const due = await d1Query(
    `SELECT id, creator_user_id, amount_kobo FROM gifts
      WHERE status = 'active' AND expires_at <= ?
      ORDER BY expires_at ASC
      LIMIT 50`,
    [now],
    nativeDB,
  )
  let expired = 0
  for (const gift of due.results ?? []) {
    const giftId = gift.id as string
    const dueShared = await getSharedMeta(giftId, nativeDB)
    if (dueShared) {
      const used = await sharedUsedCount(giftId, nativeDB)
      if (used >= dueShared.max) {
        // Every slot is taken: nothing to refund. Close it once all are delivered.
        if ((await sharedDoneCount(giftId, nativeDB)) >= dueShared.max) {
          await d1Query(
            `UPDATE gifts SET status = 'redeemed', redeemed_at = COALESCE(redeemed_at, datetime('now')), updated_at = datetime('now') WHERE id = ? AND status = 'active'`,
            [giftId],
            nativeDB,
          )
        }
        continue
      }
    }
    await d1Query(
      `UPDATE gifts
          SET status = 'expired', refund_reference = ?, cancel_reason = 'Expired: not redeemed in time', updated_at = datetime('now')
        WHERE id = ? AND status = 'active' AND expires_at <= ?`,
      [`ZPGIFTREF-${giftId}`, giftId, now],
      nativeDB,
    )
    // Verify the flip landed before paying (native path returns no meta).
    const after = (await d1Query("SELECT status, amount_kobo FROM gifts WHERE id = ? AND status = 'expired'", [giftId], nativeDB)).results?.[0]
    if (!after) continue
    let expiryRefundKobo = after.amount_kobo as number
    if (dueShared) {
      expiryRefundKobo = dueShared.unitKobo * Math.max(0, dueShared.max - (await sharedUsedCount(giftId, nativeDB)))
    }
    try {
      if (expiryRefundKobo > 0) await creditWallet(
        {
          userId: gift.creator_user_id as string,
          amountKobo: expiryRefundKobo,
          type: "gift_refund",
          reference: `ZPGIFTREF-${giftId}`,
          metadata: { kind: "gift_refund", giftId, reason: "expired" },
        },
        nativeDB,
      )
      await d1Query(
        `UPDATE gifts SET refunded_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND refunded_at IS NULL`,
        [giftId],
        nativeDB,
      ).catch(() => {})
      expired++
    } catch (err) {
      // Put the gift back so the next cron run retries the refund.
      await d1Query(
        `UPDATE gifts SET status = 'active', refund_reference = NULL, updated_at = datetime('now')
          WHERE id = ? AND status = 'expired' AND refunded_at IS NULL`,
        [giftId],
        nativeDB,
      ).catch(() => {})
      console.error("[gifts] expiry refund failed:", giftId, err)
    }
  }

  return { expired, recovered }
}

// ── Listing (creator views) ──────────────────────────────────────────────────
export async function listMyGifts(userId: string, statusFilter: string | null, limit = 50, offset = 0, nativeDB?: any) {
  const params: unknown[] = [userId]
  let whereSql = "creator_user_id = ?"
  if (statusFilter && ["active", "redeemed", "expired", "cancelled"].includes(statusFilter)) {
    whereSql += " AND status = ?"
    params.push(statusFilter)
  }
  params.push(limit + 1, offset)
  const rows = (
    await d1Query(
      `SELECT id, type, status, amount_kobo, base_amount_kobo, network_or_biller, plan_label, quantity,
              batch_id, redeemer_user_id, redeemed_at, expires_at, code_encrypted, created_at,
              (SELECT max_redemptions FROM gift_shared s WHERE s.gift_id = gifts.id) AS shared_max,
              (SELECT COUNT(*) FROM gift_redemptions r WHERE r.gift_id = gifts.id AND r.status IN ('claiming', 'done')) AS shared_used
         FROM gifts WHERE ${whereSql}
        ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      params,
      nativeDB,
    )
  ).results ?? []

  const now = new Date().toISOString().slice(0, 19).replace("T", " ")
  return {
    gifts: rows.slice(0, limit).map((g: any) => ({
      id: g.id,
      type: g.type,
      status: g.status === "active" && String(g.expires_at) <= now ? "expired" : g.status,
      amountLabel: `₦${((Number(g.base_amount_kobo) > 0 ? Number(g.base_amount_kobo) : Number(g.amount_kobo)) / 100).toLocaleString()}`,
      amountKobo: g.amount_kobo,
      networkOrBiller: g.network_or_biller,
      planLabel: g.plan_label,
      quantity: g.quantity,
      batchId: g.batch_id,
      redeemerUserId: g.redeemer_user_id,
      sharedMax: g.shared_max != null ? Number(g.shared_max) : null,
      sharedUsed: g.shared_max != null ? Number(g.shared_used ?? 0) : null,
      redeemedAt: g.redeemed_at,
      expiresAt: g.expires_at,
      createdAt: g.created_at,
      code: null as string | null, // filled by revealMyGiftCode
    })),
    hasMore: rows.length > limit,
  }
}

/** Decrypts one of the creator's own codes. Only the creator's rows decrypt. */
export async function revealMyGiftCode(userId: string, giftId: string, nativeDB?: any): Promise<string | null> {
  const row = (
    await d1Query("SELECT code_encrypted FROM gifts WHERE id = ? AND creator_user_id = ?", [giftId, userId], nativeDB)
  ).results?.[0]
  if (!row) return null
  return decryptGiftCode((row.code_encrypted as string | null) ?? null)
}

// ── Batches (bulk giveaways) ─────────────────────────────────────────────────
const BULK_TYPES: GiftType[] = ["airtime", "data", "wallet_fund", "cable"]

export interface CreateBatchParams {
  creatorUserId: string
  creatorTier: "retail" | "reseller"
  type: GiftType
  transactionPin: string
  quantity: number
  label?: string | null
  sharedMessage?: string | null
  amountKobo?: number
  networkOrBiller?: string | null
  planCode?: string | null
  planLabel?: string | null
  expectedUnitPriceKobo?: number
  ip?: string | null
  deviceHash?: string | null
}

export async function createGiftBatch(params: CreateBatchParams, nativeDB?: any): Promise<
  | { success: false; message: string; requiresPriceConfirmation?: boolean; actualUnitPriceKobo?: number }
  | { success: true; batchId: string; quantity: number; totalDebitedKobo: number; newBalanceKobo: number; codes: string[] }
> {
  if (!BULK_TYPES.includes(params.type)) {
    return { success: false, message: "Batches support airtime, data, wallet fund and cable gifts only." }
  }
  if (!(await isGiftTypeEnabled(params.type, nativeDB))) {
    return { success: false, message: "This kind of gift is currently unavailable. Please try again later." }
  }

  const quantity = Math.floor(params.quantity)
  if (!Number.isInteger(quantity) || quantity < 2) {
    return { success: false, message: "A batch needs at least 2 codes. Use single gift creation for one code." }
  }
  const cap = await getSettingNumber(
    params.creatorTier === "reseller" ? "gift_bulk_max_quantity_reseller" : "gift_bulk_max_quantity_retail",
    params.creatorTier === "reseller" ? 100 : 30,
    nativeDB,
  )
  if (quantity > cap) {
    return { success: false, message: `You can create at most ${cap} codes in one batch.` }
  }

  // Same price resolution + lock as a single gift, applied per unit.
  let unitCharge: number
  let unitBase: number
  try {
    const charge = await resolveGiftCharge(params, params.creatorTier, nativeDB)
    unitCharge = charge.chargeAmountKobo
    unitBase = charge.baseAmountKobo
  } catch (err) {
    if (err instanceof Error && err.message === "NO_PRICE_CONFIGURED") {
      return { success: false, message: "No price is configured for this selection yet. Please contact support." }
    }
    throw err
  }
  if (params.expectedUnitPriceKobo !== undefined && params.expectedUnitPriceKobo !== unitCharge) {
    return {
      success: false,
      message: "The price per code has changed since you loaded the page. Please confirm the new price to continue.",
      requiresPriceConfirmation: true,
      actualUnitPriceKobo: unitCharge,
    }
  }
  if (params.type === "airtime") {
    const min = await getSettingNumber("gift_airtime_min_kobo", 50000, nativeDB)
    const max = await getSettingNumber("gift_airtime_max_kobo", 50000000, nativeDB)
    if (!Number.isInteger(params.amountKobo) || (params.amountKobo as number) < min || (params.amountKobo as number) > max) {
      return { success: false, message: `Airtime gifts must be between ₦${(min / 100).toLocaleString()} and ₦${(max / 100).toLocaleString()}.` }
    }
  }

  // Creation limits: a batch counts as its quantity against the daily limit.
  const dailyLimit = await getSettingNumber(
    params.creatorTier === "reseller" ? "gift_daily_create_limit_reseller" : "gift_daily_create_limit_retail",
    params.creatorTier === "reseller" ? 50 : 10,
    nativeDB,
  )
  const createdToday = await countAttempts(
    `action = 'create' AND success = 1 AND user_id = ? AND substr(created_at, 1, 10) = substr(datetime('now'), 1, 10)`,
    [params.creatorUserId],
    nativeDB,
  )
  if (createdToday + quantity > dailyLimit) {
    return { success: false, message: `A batch of ${quantity} would exceed today's limit of ${dailyLimit} gifts. Please try a smaller batch or continue tomorrow.` }
  }

  // PIN.
  const creatorResult = await d1Query("SELECT transaction_pin_hash, phone, status FROM users WHERE id = ?", [params.creatorUserId], nativeDB)
  const creator = creatorResult.results?.[0]
  if (!creator) return { success: false, message: "Account not found" }
  if (creator.status !== "active") return { success: false, message: "Your account cannot create gifts. Please contact support." }
  if (await isNumberBlocked(creator.phone, nativeDB)) {
    return { success: false, message: "Purchases are disabled on this account. Please contact support." }
  }
  if (!creator.transaction_pin_hash) return { success: false, message: "Please set a transaction PIN before creating gifts" }
  const pinCheck = await checkPinWithLimit(params.creatorUserId, params.transactionPin, creator.transaction_pin_hash, nativeDB)
  if (!pinCheck.ok) return { success: false, message: pinCheck.message }

  const totalKobo = unitCharge * quantity
  const batchId = randomUUID()

  // ONE debit for the whole batch, claimed by the batch row's UNIQUE
  // reference. If the balance is short, no batch row and no codes exist.
  const batchRef = `ZPGIFTBATCH-${batchId}`
  try {
    await d1Query(
      `INSERT INTO gift_batches
        (id, creator_user_id, type, label, shared_message, quantity, unit_amount_kobo, total_debited_kobo,
         network_or_biller, plan_code, plan_label, reference, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment')`,
      [
        batchId,
        params.creatorUserId,
        params.type,
        params.label?.trim().slice(0, 80) || null,
        params.sharedMessage?.trim().slice(0, 140) || null,
        quantity,
        unitCharge,
        totalKobo,
        params.networkOrBiller ?? null,
        params.planCode ?? null,
        params.planLabel ?? null,
        batchRef,
      ],
      nativeDB,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/unique|constraint/i.test(msg)) {
      return { success: false, message: "Your previous attempt is still being processed. Please wait a moment and check My Gifts." }
    }
    throw err
  }

  const debit = await debitWallet(
    {
      userId: params.creatorUserId,
      amountKobo: totalKobo,
      type: "gift_create",
      reference: batchRef,
      metadata: { kind: "gift_batch", batchId, giftType: params.type, quantity },
    },
    nativeDB,
  )
  if (!debit.success) {
    await d1Query("DELETE FROM gift_batches WHERE id = ? AND status = 'pending_payment'", [batchId], nativeDB).catch((cleanupErr) =>
      console.error("[gifts] failed to release pending batch claim:", batchId, cleanupErr),
    )
    return { success: false, message: debit.message ?? "You do not have enough wallet balance for this batch. Fund your wallet and try again." }
  }

  // Debit succeeded - now and only now are the codes inserted.
  const codes: string[] = []
  const expiryDays = await getSettingNumber("gift_expiry_days", 30, nativeDB)
  const expiresAt = new Date(Date.now() + expiryDays * 86_400_000).toISOString().slice(0, 19).replace("T", " ")
  for (let i = 0; i < quantity; i++) {
    const giftId = randomUUID()
    const code = generateGiftCode()
    const codeHash = await sha256Hex(normalizeGiftCode(code))
    const codeEncrypted = await encryptGiftCode(code)
    try {
      await d1Query(
        `INSERT INTO gifts
          (id, code_hash, code_encrypted, type, creator_user_id, batch_id, status, amount_kobo, base_amount_kobo,
           network_or_biller, plan_code, plan_label, quantity, shared_message, reference, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [
          giftId,
          codeHash,
          codeEncrypted,
          params.type,
          params.creatorUserId,
          batchId,
          unitCharge,
          unitBase,
          params.networkOrBiller ?? null,
          params.planCode ?? null,
          params.planLabel ?? null,
          params.sharedMessage?.trim().slice(0, 140) || null,
          `ZPGIFT-${giftId}`,
          expiresAt,
        ],
        nativeDB,
      )
      codes.push(code)
    } catch (err) {
      // A failed code insert mid-batch must not strand creator money: roll
      // the whole batch back by refunding what was debited and marking the
      // batch cancelled. Codes already inserted keep working (they are
      // individually refundable/cancellable), and the shortfall is refunded.
      console.error("[gifts] batch code insert failed, refunding batch:", batchId, err)
      await creditWallet(
        {
          userId: params.creatorUserId,
          amountKobo: totalKobo,
          type: "gift_refund",
          reference: `ZPGIFTREF-${batchId}`,
          metadata: { kind: "gift_refund", batchId, reason: "batch_creation_failed" },
        },
        nativeDB,
      ).catch((refundErr) => console.error("[gifts] batch failure refund ALSO failed:", batchId, refundErr))
      await d1Query(
        `UPDATE gift_batches SET status = 'cancelled', cancelled_at = datetime('now') WHERE id = ?`,
        [batchId],
        nativeDB,
      ).catch(() => {})
      return { success: false, message: "The batch could not be created. Your wallet has been refunded - codes already created stay valid. Please try again." }
    }
  }

  await d1Query(`UPDATE gift_batches SET status = 'active', created_at = datetime('now') WHERE id = ?`, [batchId], nativeDB).catch(() => {})

  await logGiftAttempt(
    { userId: params.creatorUserId, ip: params.ip, deviceHash: params.deviceHash, action: "create", success: true, detail: `batch:${params.type}:${quantity}` },
    nativeDB,
  )

  return { success: true, batchId, quantity, totalDebitedKobo: totalKobo, newBalanceKobo: debit.newBalanceKobo, codes }
}

export async function listMyBatches(userId: string, limit = 20, nativeDB?: any) {
  const rows = (
    await d1Query(
      `SELECT b.*,
              (SELECT COUNT(*) FROM gifts g WHERE g.batch_id = b.id) AS codes_total,
              (SELECT COUNT(*) FROM gifts g WHERE g.batch_id = b.id AND g.status = 'redeemed') AS codes_redeemed,
              (SELECT COUNT(*) FROM gifts g WHERE g.batch_id = b.id AND g.status IN ('active','redeeming')) AS codes_open
         FROM gift_batches b
        WHERE b.creator_user_id = ?
        ORDER BY b.created_at DESC LIMIT ?`,
      [userId, limit],
      nativeDB,
    )
  ).results ?? []
  return rows
}

export async function getMyBatch(userId: string, batchId: string, nativeDB?: any) {
  const batch = (
    await d1Query("SELECT * FROM gift_batches WHERE id = ? AND creator_user_id = ?", [batchId, userId], nativeDB)
  ).results?.[0]
  if (!batch) return null
  const codes = (
    await d1Query(
      `SELECT id, status, amount_kobo, base_amount_kobo, expires_at, redeemed_at, code_encrypted, created_at
         FROM gifts WHERE batch_id = ? ORDER BY created_at ASC`,
      [batchId],
      nativeDB,
    )
  ).results ?? []
  const withCodes = []
  for (const c of codes) {
    withCodes.push({
      id: c.id,
      status: c.status,
      expiresAt: c.expires_at,
      redeemedAt: c.redeemed_at,
      valueLabel: `₦${((Number(c.base_amount_kobo) > 0 ? Number(c.base_amount_kobo) : Number(c.amount_kobo)) / 100).toLocaleString()}`,
      code: await decryptGiftCode((c.code_encrypted as string | null) ?? null),
    })
  }
  return { batch, codes: withCodes }
}

/**
 * Cancels every still-unredeemed code in one of the creator's batches and
 * refunds each one individually (ZPGIFTREF-<giftId> per gift), so the
 * refund is per-code idempotent and partially-failed batches are safe.
 */
export async function cancelMyBatch(userId: string, batchId: string, nativeDB?: any): Promise<{ success: boolean; message: string; cancelled: number; refundedKobo: number }> {
  const batch = (
    await d1Query("SELECT id FROM gift_batches WHERE id = ? AND creator_user_id = ?", [batchId, userId], nativeDB)
  ).results?.[0]
  if (!batch) return { success: false, message: "Batch not found.", cancelled: 0, refundedKobo: 0 }

  const open = (
    await d1Query(`SELECT id, amount_kobo FROM gifts WHERE batch_id = ? AND status = 'active'`, [batchId], nativeDB)
  ).results ?? []
  let cancelled = 0
  let refundedKobo = 0
  for (const gift of open) {
    const result = await cancelGiftByCreator(gift.id as string, userId, nativeDB)
    if (result.success) {
      cancelled++
      refundedKobo += Number(gift.amount_kobo)
    }
  }
  if (cancelled === 0) return { success: false, message: "No open codes left to cancel in this batch.", cancelled, refundedKobo }
  await d1Query(
    `UPDATE gift_batches SET status = 'cancelled', cancelled_at = datetime('now')
      WHERE id = ? AND NOT EXISTS (SELECT 1 FROM gifts g WHERE g.batch_id = gift_batches.id AND g.status = 'active')`,
    [batchId],
    nativeDB,
  ).catch(() => {})
  return {
    success: true,
    message: `${cancelled} code${cancelled === 1 ? "" : "s"} cancelled. ₦${(refundedKobo / 100).toLocaleString()} is on its way back to your wallet.`,
    cancelled,
    refundedKobo,
  }
}

// ── Reopen after failed fulfillment ──────────────────────────────────────────
/**
 * Called by every "this order failed" path (reconcile cron, orphan
 * recovery, admin review) BEFORE it would refund the order's wallet: when
 * the order belongs to a gift, the prepaid money belongs to the CREATOR -
 * the redeemer's wallet must NOT be refunded. Instead the gift reopens to
 * 'active' so somebody can claim it again (or the creator can cancel it).
 * Returns true when the order was a gift and was reopened.
 */
export async function reopenGiftForFailedOrder(orderId: string, reason: string, nativeDB?: any): Promise<boolean> {
  // Shared code: free that one redemption slot, leave everyone else alone.
  const sharedRow = (
    await d1Query(
      `SELECT r.id, r.gift_id, g.status AS gift_status, g.creator_user_id, s.unit_charge_kobo
         FROM gift_redemptions r
         JOIN gifts g ON g.id = r.gift_id
         JOIN gift_shared s ON s.gift_id = r.gift_id
        WHERE r.order_id = ? LIMIT 1`,
      [orderId],
      nativeDB,
    )
  ).results?.[0]
  if (sharedRow) {
    await d1Query("DELETE FROM gift_redemptions WHERE id = ?", [sharedRow.id], nativeDB)
    if (sharedRow.gift_status === "redeemed") {
      await d1Query(
        `UPDATE gifts SET status = 'active', redeemed_at = NULL, cancel_reason = ?, updated_at = datetime('now') WHERE id = ? AND status = 'redeemed'`,
        [`Reopened: order failed (${String(reason).slice(0, 150)})`.slice(0, 200), sharedRow.gift_id],
        nativeDB,
      )
    }
    await refundFreedSlotIfEnded(sharedRow, nativeDB)
    return true
  }
  const gift = (
    await d1Query(
      `SELECT id, status FROM gifts WHERE last_order_id = ? AND status IN ('redeeming', 'redeemed') LIMIT 1`,
      [orderId],
      nativeDB,
    )
  ).results?.[0]
  if (!gift) return false

  await d1Query(
    `UPDATE gifts
        SET status = 'active', redeemer_user_id = NULL, redeemed_at = NULL, last_order_id = NULL,
            cancel_reason = ?, updated_at = datetime('now')
      WHERE id = ? AND status IN ('redeeming', 'redeemed')`,
    [`Reopened: order failed (${String(reason).slice(0, 150)})`.slice(0, 200), gift.id],
    nativeDB,
  )
  return true
}

/** True when an order was created by gift redemption (skip cashback/rewards). */
export async function isGiftOrder(orderId: string, nativeDB?: any): Promise<boolean> {
  const r = await d1Query(`SELECT 1 AS hit FROM gifts WHERE last_order_id = ? LIMIT 1`, [orderId], nativeDB)
  if ((r.results?.length ?? 0) > 0) return true
  const shared = await d1Query(`SELECT 1 AS hit FROM gift_redemptions WHERE order_id = ? LIMIT 1`, [orderId], nativeDB)
  return (shared.results?.length ?? 0) > 0
}

// ── Admin ────────────────────────────────────────────────────────────────────
export async function adminSearchGifts(opts: {
  search?: string | null
  type?: string | null
  status?: string | null
  batchId?: string | null
  limit?: number
  offset?: number
}, nativeDB?: any) {
  const where: string[] = []
  const params: unknown[] = []
  if (opts.search?.trim()) {
    const s = opts.search.trim()
    where.push("(g.id = ? OR u.phone LIKE ? OR u.full_name LIKE ? OR r.phone LIKE ? OR g.recipient_phone LIKE ? OR g.code_hash = ?)")
    params.push(s, `%${s}%`, `%${s}%`, `%${s}%`, `%${s}%`, s.length >= 8 ? await sha256Hex(normalizeGiftCode(s)) : "0000")
  }
  if (opts.type && GIFT_TYPES.includes(opts.type as GiftType)) {
    where.push("g.type = ?")
    params.push(opts.type)
  }
  if (opts.status && ["pending_payment", "active", "redeeming", "redeemed", "expired", "cancelled"].includes(opts.status)) {
    where.push("g.status = ?")
    params.push(opts.status)
  }
  if (opts.batchId) {
    where.push("g.batch_id = ?")
    params.push(opts.batchId)
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : ""
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50))
  const offset = Math.max(0, opts.offset ?? 0)
  const rows = (
    await d1Query(
      `SELECT g.*, cu.full_name AS creator_name, cu.phone AS creator_phone,
              ru.full_name AS redeemer_name, ru.phone AS redeemer_phone,
              (SELECT max_redemptions FROM gift_shared s WHERE s.gift_id = g.id) AS shared_max,
              (SELECT COUNT(*) FROM gift_redemptions r WHERE r.gift_id = g.id AND r.status IN ('claiming', 'done')) AS shared_used
         FROM gifts g
         JOIN users cu ON cu.id = g.creator_user_id
         LEFT JOIN users ru ON ru.id = g.redeemer_user_id
         ${whereSql}
        ORDER BY g.created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit + 1, offset],
      nativeDB,
    )
  ).results ?? []
  return { gifts: rows.slice(0, limit), hasMore: rows.length > limit }
}

/** Money currently held in unredeemed gifts, plus headline totals. */
export async function adminGiftTotals(nativeDB?: any) {
  const r = await d1Query(
    `SELECT
        COALESCE(SUM(CASE WHEN status IN ('active', 'redeeming') THEN
          COALESCE((SELECT s.unit_charge_kobo * MAX(s.max_redemptions - (SELECT COUNT(*) FROM gift_redemptions r WHERE r.gift_id = gifts.id AND r.status IN ('claiming', 'done')), 0)
                      FROM gift_shared s WHERE s.gift_id = gifts.id), amount_kobo)
        ELSE 0 END), 0) AS held_kobo,
        COUNT(CASE WHEN status = 'active' THEN 1 END) AS active_count,
        COUNT(CASE WHEN status = 'redeemed' THEN 1 END) AS redeemed_count,
        COUNT(CASE WHEN status = 'expired' THEN 1 END) AS expired_count,
        COUNT(CASE WHEN status = 'cancelled' THEN 1 END) AS cancelled_count,
        COALESCE(SUM(amount_kobo), 0) AS created_kobo,
        COALESCE(SUM(CASE WHEN status IN ('expired', 'cancelled') THEN amount_kobo ELSE 0 END), 0) AS refunded_kobo
       FROM gifts`,
    [],
    nativeDB,
  )
  const row = r.results?.[0] ?? {}
  return {
    heldKobo: Number(row.held_kobo ?? 0),
    activeCount: Number(row.active_count ?? 0),
    redeemedCount: Number(row.redeemed_count ?? 0),
    expiredCount: Number(row.expired_count ?? 0),
    cancelledCount: Number(row.cancelled_count ?? 0),
    createdKobo: Number(row.created_kobo ?? 0),
    refundedKobo: Number(row.refunded_kobo ?? 0),
  }
}

export async function adminCancelGift(giftId: string, adminUserId: string, nativeDB?: any): Promise<{ success: boolean; message: string }> {
  const gift = (await d1Query("SELECT id, creator_user_id, status FROM gifts WHERE id = ?", [giftId], nativeDB)).results?.[0]
  if (!gift) return { success: false, message: "Gift not found" }
  if (gift.status !== "active") return { success: false, message: `Only active gifts can be cancelled (this one is ${gift.status})` }
  const result = await cancelGiftByCreator(giftId, gift.creator_user_id as string, nativeDB)
  if (result.success) {
    await d1Query(
      `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, after_json)
       VALUES (?, ?, 'gift.cancel_refund', 'gifts', ?, ?)`,
      [randomUUID(), adminUserId, giftId, JSON.stringify({ refunded: true })],
      nativeDB,
    ).catch(() => {})
  }
  return result
}

export async function adminExtendGiftExpiry(giftId: string, adminUserId: string, days: number, nativeDB?: any): Promise<{ success: boolean; message: string }> {
  const addDays = Math.floor(days)
  if (addDays < 1 || addDays > 365) return { success: false, message: "Extension must be between 1 and 365 days" }
  const gift = (await d1Query("SELECT id, status, expires_at FROM gifts WHERE id = ?", [giftId], nativeDB)).results?.[0]
  if (!gift) return { success: false, message: "Gift not found" }
  if (!["active", "expired"].includes(gift.status as string)) {
    return { success: false, message: `Only active or expired gifts can be extended (this one is ${gift.status})` }
  }
  const baseMs = gift.status === "expired" ? Date.now() : Date.parse(String(gift.expires_at).replace(" ", "T") + "Z") || Date.now()
  const newExpiry = new Date(baseMs + addDays * 86_400_000).toISOString().slice(0, 19).replace("T", " ")
  await d1Query(
    `UPDATE gifts SET status = 'active', expires_at = ?, cancel_reason = NULL, updated_at = datetime('now')
      WHERE id = ? AND status IN ('active', 'expired')`,
    [newExpiry, giftId],
    nativeDB,
  )
  await d1Query(
    `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, before_json, after_json)
     VALUES (?, ?, 'gift.extend_expiry', 'gifts', ?, ?, ?)`,
    [randomUUID(), adminUserId, giftId, JSON.stringify({ expires_at: gift.expires_at, status: gift.status }), JSON.stringify({ expires_at: newExpiry })],
    nativeDB,
  ).catch(() => {})
  return { success: true, message: `Expiry extended to ${newExpiry}` }
}

// ── Public config for the create UI ─────────────────────────────────────────
export async function getGiftConfig(nativeDB?: any, tier: "retail" | "reseller" = "retail") {
  const sharedMaxRecipients = await getSettingNumber(
    tier === "reseller" ? "gift_shared_max_recipients_reseller" : "gift_shared_max_recipients_retail",
    tier === "reseller" ? 100 : 20,
    nativeDB,
  )
  const sharedEnabled = await isFeatureEnabled("service_gift_shared", nativeDB)
  const [airtimeMin, airtimeMax, expiryDays] = await Promise.all([
    getSettingNumber("gift_airtime_min_kobo", 50000, nativeDB),
    getSettingNumber("gift_airtime_max_kobo", 50000000, nativeDB),
    getSettingNumber("gift_expiry_days", 30, nativeDB),
  ])
  const enabled: Record<string, boolean> = {}
  for (const type of GIFT_TYPES) enabled[type] = await isGiftTypeEnabled(type, nativeDB)
  return {
    airtimeMinKobo: airtimeMin,
    airtimeMaxKobo: airtimeMax,
    expiryDays,
    sharedEnabled,
    sharedMaxRecipients,
    enabled,
    masterEnabled: enabled.airtime || enabled.data || enabled.wallet_fund || enabled.cable || enabled.electricity || enabled.exam_pin,
  }
}
