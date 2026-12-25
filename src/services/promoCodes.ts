// src/services/promoCodes.ts
// RETENTION FEATURE — admin-issued promo/coupon codes.
//
// The admin creates codes at /admin/promo-codes; customers type them in
// at checkout and the discount is applied server-side inside
// purchaseFlow.ts (the client's validated preview is never trusted with
// money math). A code is either GENERAL (service_type NULL — works on
// any service) or SPECIFIC to one service type, with a percentage or
// flat-kobo discount, optional min purchase, per-code + per-user
// redemption caps and an optional window.
//
// LIFECYCLE: a redemption row is inserted when the order is created
// (order_id UNIQUE = one redemption per order) and DELETED when that
// order fails or is refunded — the same "prize is never lost to a
// failed delivery" contract spin vouchers use. times_used on the code
// is kept in sync.
//
// REMOVING THIS FEATURE LATER: delete this file, the two promo_code*
// routes, the admin page + nav entry, the PromoCodeField component,
// the promoCode plumbing in purchaseFlow.ts/vtuOrders.ts, and drop the
// promo_codes / promo_code_redemptions tables.

import { d1Query } from "@/lib/d1"
import { randomUUID } from "crypto"

export interface PromoCode {
  id: string
  code: string
  description: string | null
  discountType: "percentage" | "flat"
  discountValue: number
  maxDiscountKobo: number
  minPurchaseKobo: number
  serviceType: string | null
  startsAt: string | null
  expiresAt: string | null
  maxRedemptions: number
  maxRedemptionsPerUser: number
  timesUsed: number
  isEnabled: boolean
  createdAt: string
}

function mapCode(r: any): PromoCode {
  return {
    id: r.id,
    code: r.code,
    description: r.description ?? null,
    discountType: r.discount_type === "flat" ? "flat" : "percentage",
    discountValue: Number(r.discount_value ?? 0),
    maxDiscountKobo: Number(r.max_discount_kobo ?? 0),
    minPurchaseKobo: Number(r.min_purchase_kobo ?? 0),
    serviceType: r.service_type ?? null,
    startsAt: r.starts_at ?? null,
    expiresAt: r.expires_at ?? null,
    maxRedemptions: Number(r.max_redemptions ?? 0),
    maxRedemptionsPerUser: Number(r.max_redemptions_per_user ?? 1),
    timesUsed: Number(r.times_used ?? 0),
    isEnabled: r.is_enabled === 1,
    createdAt: r.created_at,
  }
}

export async function listPromoCodes(nativeDB?: any): Promise<PromoCode[]> {
  const result = await d1Query("SELECT * FROM promo_codes ORDER BY created_at DESC LIMIT 200", [], nativeDB)
  return (result.results ?? []).map(mapCode)
}

export interface CreatePromoCodeParams {
  code: string
  description?: string | null
  discountType: "percentage" | "flat"
  discountValue: number
  maxDiscountKobo?: number
  minPurchaseKobo?: number
  serviceType?: string | null
  startsAt?: string | null
  expiresAt?: string | null
  maxRedemptions?: number
  maxRedemptionsPerUser?: number
}

const CODE_SHAPE = /^[A-Z0-9_-]{3,24}$/

export async function createPromoCode(params: CreatePromoCodeParams, adminUserId: string, nativeDB?: any): Promise<{ ok: boolean; message: string; id?: string }> {
  const code = String(params.code ?? "").trim().toUpperCase()
  if (!CODE_SHAPE.test(code)) {
    return { ok: false, message: "Code must be 3-24 characters: letters, numbers, hyphen or underscore." }
  }
  const discountType = params.discountType === "flat" ? "flat" : "percentage"
  const discountValue = Math.round(Number(params.discountValue ?? 0))
  if (discountType === "percentage" && (!Number.isInteger(discountValue) || discountValue < 1 || discountValue > 100)) {
    return { ok: false, message: "Percentage discount must be between 1 and 100." }
  }
  if (discountType === "flat" && (!Number.isInteger(discountValue) || discountValue < 100)) {
    return { ok: false, message: "Flat discount must be at least ₦1." }
  }
  const serviceType = params.serviceType && params.serviceType.trim() ? params.serviceType.trim() : null
  const maxDiscountKobo = Math.max(0, Math.round(Number(params.maxDiscountKobo ?? 0)) || 0)
  const minPurchaseKobo = Math.max(0, Math.round(Number(params.minPurchaseKobo ?? 0)) || 0)
  const maxRedemptions = Math.max(0, Math.round(Number(params.maxRedemptions ?? 0)) || 0)
  const maxRedemptionsPerUser = Math.max(0, Math.round(Number(params.maxRedemptionsPerUser ?? 1)) || 0)

  const id = randomUUID()
  try {
    await d1Query(
      `INSERT INTO promo_codes
        (id, code, description, discount_type, discount_value, max_discount_kobo, min_purchase_kobo,
         service_type, starts_at, expires_at, max_redemptions, max_redemptions_per_user, is_enabled, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        id,
        code,
        params.description?.trim() || null,
        discountType,
        discountValue,
        maxDiscountKobo,
        minPurchaseKobo,
        serviceType,
        params.startsAt?.trim() || null,
        params.expiresAt?.trim() || null,
        maxRedemptions,
        maxRedemptionsPerUser,
        adminUserId,
      ],
      nativeDB,
    )
  } catch (err) {
    if (err instanceof Error && /unique/i.test(err.message)) {
      return { ok: false, message: `A promo code named "${code}" already exists.` }
    }
    throw err
  }
  return { ok: true, message: "Promo code created.", id }
}

export async function setPromoCodeEnabled(id: string, isEnabled: boolean, nativeDB?: any): Promise<void> {
  await d1Query("UPDATE promo_codes SET is_enabled = ?, updated_at = datetime('now') WHERE id = ?", [isEnabled ? 1 : 0, id], nativeDB)
}

export async function deletePromoCode(id: string, nativeDB?: any): Promise<void> {
  await d1Query("DELETE FROM promo_codes WHERE id = ?", [id], nativeDB)
}

// ── Checkout-side validation + redemption ────────────────────────────

export interface PromoValidation {
  valid: boolean
  message: string
  promoCodeId?: string
  code?: string
  discountKobo?: number
  discountLabel?: string
}

/** The one discount formula, shared by validate + redeem so the preview
 *  the customer sees can never differ from what purchaseFlow charges. */
export function computePromoDiscount(promo: {
  discountType: "percentage" | "flat"
  discountValue: number
  maxDiscountKobo: number
}, amountKobo: number): number {
  let discount =
    promo.discountType === "flat"
      ? Math.min(promo.discountValue, amountKobo)
      : Math.floor((amountKobo * promo.discountValue) / 100)
  if (promo.discountType === "percentage" && promo.maxDiscountKobo > 0) {
    discount = Math.min(discount, promo.maxDiscountKobo)
  }
  // Never discount the whole purchase to nothing (same floor as spin coupons).
  discount = Math.min(discount, Math.max(0, amountKobo - 100))
  return Math.max(0, discount)
}

export function discountLabel(promo: Pick<PromoCode, "discountType" | "discountValue" | "maxDiscountKobo">): string {
  if (promo.discountType === "flat") return `₦${(promo.discountValue / 100).toLocaleString()} off`
  const cap = promo.maxDiscountKobo > 0 ? ` (max ₦${(promo.maxDiscountKobo / 100).toLocaleString()})` : ""
  return `${promo.discountValue}% off${cap}`
}

/**
 * Validates a code the customer typed at checkout. Read-only — the
 * redemption only happens when the order is actually created, so a
 * validated code can still be gone (or capped) by purchase time; the
 * purchase flow re-validates and fails soft (no discount, purchase
 * still allowed) in that case.
 */
export async function validatePromoCode(
  params: { userId: string; code: string; serviceType: string; amountKobo: number },
  nativeDB?: any,
): Promise<PromoValidation> {
  const code = String(params.code ?? "").trim().toUpperCase()
  if (!code) return { valid: false, message: "Enter a promo code." }

  const result = await d1Query("SELECT * FROM promo_codes WHERE code = ? LIMIT 1", [code], nativeDB)
  const row = result.results?.[0]
  if (!row) return { valid: false, message: "That promo code doesn't exist." }
  const promo = mapCode(row)
  if (!promo.isEnabled) return { valid: false, message: "This promo code is no longer active." }

  const nowSql = String((await d1Query("SELECT datetime('now') AS now", [], nativeDB)).results?.[0]?.now ?? "")
  if (promo.startsAt && nowSql && promo.startsAt > nowSql) {
    return { valid: false, message: `This promo code isn't active yet (starts ${promo.startsAt.slice(0, 10)}).` }
  }
  if (promo.expiresAt && nowSql && promo.expiresAt <= nowSql) {
    return { valid: false, message: "This promo code has expired." }
  }
  if (promo.serviceType && promo.serviceType !== params.serviceType) {
    return { valid: false, message: `This code only works on ${promo.serviceType.replaceAll("_", " ")} purchases.` }
  }
  if (promo.minPurchaseKobo > 0 && params.amountKobo < promo.minPurchaseKobo) {
    return { valid: false, message: `This code needs a minimum purchase of ₦${(promo.minPurchaseKobo / 100).toLocaleString()}.` }
  }
  if (promo.maxRedemptions > 0 && promo.timesUsed >= promo.maxRedemptions) {
    return { valid: false, message: "This promo code has been fully redeemed." }
  }
  if (promo.maxRedemptionsPerUser > 0) {
    const used = await d1Query(
      "SELECT COUNT(*) AS n FROM promo_code_redemptions WHERE promo_code_id = ? AND user_id = ?",
      [promo.id, params.userId],
      nativeDB,
    )
    if (Number(used.results?.[0]?.n ?? 0) >= promo.maxRedemptionsPerUser) {
      return { valid: false, message: "You've already used this promo code." }
    }
  }

  const discountKobo = computePromoDiscount(promo, params.amountKobo)
  if (discountKobo <= 0) {
    return { valid: false, message: "This code doesn't discount this purchase." }
  }
  return {
    valid: true,
    message: "Promo code applied.",
    promoCodeId: promo.id,
    code: promo.code,
    discountKobo,
    discountLabel: discountLabel(promo),
  }
}

/**
 * Claims a redemption for a freshly created order. The caps are
 * re-checked INSIDE the INSERT (EXISTS subquery), so two orders racing
 * for the last slot can't both get it. Returns null when the code
 * became invalid between checkout preview and purchase — callers treat
 * that as "no discount, purchase proceeds at full price".
 */
export async function redeemPromoCode(
  params: { promoCodeId: string; userId: string; orderId: string; discountKobo: number },
  nativeDB?: any,
): Promise<boolean> {
  const inserted = await d1Query(
    `INSERT INTO promo_code_redemptions (id, promo_code_id, user_id, order_id, discount_kobo)
     SELECT ?, ?, ?, ?, ?
     WHERE EXISTS (
       SELECT 1 FROM promo_codes pc
        WHERE pc.id = ?
          AND pc.is_enabled = 1
          AND (pc.starts_at IS NULL OR pc.starts_at <= datetime('now'))
          AND (pc.expires_at IS NULL OR pc.expires_at > datetime('now'))
          AND (pc.max_redemptions = 0 OR pc.times_used < pc.max_redemptions)
          AND (pc.max_redemptions_per_user = 0 OR
               (SELECT COUNT(*) FROM promo_code_redemptions r
                 WHERE r.promo_code_id = pc.id AND r.user_id = ?) < pc.max_redemptions_per_user)
     )
     RETURNING id`,
    [
      randomUUID(),
      params.promoCodeId,
      params.userId,
      params.orderId,
      params.discountKobo,
      params.promoCodeId,
      params.userId,
    ],
    nativeDB,
  )
  if ((inserted.results?.length ?? 0) === 0) return false

  const bumped = await d1Query(
    "UPDATE promo_codes SET times_used = times_used + 1, updated_at = datetime('now') WHERE id = ? AND (max_redemptions = 0 OR times_used < max_redemptions) RETURNING id",
    [params.promoCodeId],
    nativeDB,
  )
  if ((bumped.results?.length ?? 0) === 0) {
    // Raced past the global cap between INSERT and UPDATE — undo.
    await d1Query("DELETE FROM promo_code_redemptions WHERE order_id = ?", [params.orderId], nativeDB)
    return false
  }
  return true
}

/**
 * Releases the redemption attached to an order (the order failed or was
 * refunded — the customer keeps neither the discount money nor the "used"
 * slot). Best-effort and silent: money paths must never depend on it.
 */
export async function releasePromoForOrder(orderId: string, nativeDB?: any): Promise<void> {
  try {
    const released = await d1Query(
      "DELETE FROM promo_code_redemptions WHERE order_id = ? RETURNING promo_code_id",
      [orderId],
      nativeDB,
    )
    const codeId = released.results?.[0]?.promo_code_id
    if (codeId) {
      await d1Query("UPDATE promo_codes SET times_used = MAX(times_used - 1, 0) WHERE id = ?", [codeId], nativeDB)
    }
  } catch (err) {
    console.error("[promoCodes] Failed to release redemption for order:", orderId, err)
  }
}
