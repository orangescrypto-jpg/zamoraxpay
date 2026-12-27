// src/services/giftFulfillment.ts
// Delivers a claimed gift to its redeemer by composing the LOW-LEVEL pieces
// of the purchase pipeline: lookupPrice -> createPendingOrder ->
// executeVtuPurchase -> finalizeOrder.
//
// WHY NOT runPurchaseFlow
// runPurchaseFlow debits a wallet, requires a transaction PIN and applies
// promo codes, spin coupons, cashback, referral and ambassador rewards.
// A gift is PREPAID: the creator already paid when the code was created, so
// redemption must never touch a wallet, never ask for a PIN and never pay
// rewards twice (product decision: gifts earn NO cashback/referral/
// ambassador commission/spin tickets - creation counts as the purchase).
// This module therefore calls the same four primitives purchaseFlow uses,
// minus every wallet/reward step, and records the order against the
// REDEEMER so it shows in their history with a gift note.
//
// FAILURE CONTRACT (see src/services/gifts.ts claimGiftForRedemption)
//   - provider outright failure  -> order finalized 'failed', gift released
//     back to 'active', NO refund to anyone (the creator's money stays in
//     the gift and someone can claim it again).
//   - provider pending           -> order stays 'pending', gift stays
//     'redeemed' with its order id; the reconcile cron / orphan recovery /
//     admin review reopen the gift instead of refunding the redeemer if the
//     order eventually fails (see reopenGiftForFailedOrder in gifts.ts).

import { lookupPrice } from "@/src/services/pricing"
import { createPendingOrder, finalizeOrder } from "@/src/services/vtuOrders"
import { executeVtuPurchase } from "@/src/services/vtuRouter"
import { d1Query } from "@/lib/d1"
import { detectNetwork } from "@/lib/networkDetect"
import { finishGiftRedemption, creditWalletFundGift, releaseClaimForGift, linkGiftOrder, holdsGiftClaim, logGiftAttempt } from "@/src/services/gifts"
import type { VtuServiceType } from "@/src/types"
import type { VtuDeliveredData } from "@/src/services/providers/vtu/types"

export interface FulfillGiftParams {
  giftId: string
  redeemerUserId: string
  redeemerPhone: string | null
  // airtime gifts only: the detected/confirmed network to send to
  networkOverride?: string | null
  ip?: string | null
  deviceHash?: string | null
}

export interface FulfillGiftResult {
  success: boolean
  pending: boolean
  message: string
  orderId?: string
  deliveredData?: VtuDeliveredData
}

export async function fulfillGift(params: FulfillGiftParams, nativeDB?: any): Promise<FulfillGiftResult> {
  const gift = (
    await d1Query(
      `SELECT id, type, creator_user_id, network_or_biller, plan_code, plan_label, quantity,
              amount_kobo, base_amount_kobo, status, redeemer_user_id
         FROM gifts WHERE id = ?`,
      [params.giftId],
      nativeDB,
    )
  ).results?.[0]
  if (!gift) return { success: false, pending: false, message: "Gift not found." }
  if (!(await holdsGiftClaim(gift, params.redeemerUserId, nativeDB))) {
    return { success: false, pending: false, message: "This gift is not claimed by you." }
  }

  const giftType = gift.type as string
  const serviceType = giftType === "wallet_fund" ? null : (giftType as VtuServiceType)

  // WALLET FUND: no provider at all. Credit the logged-in redeemer's own
  // wallet. The UNIQUE ZPGIFTRD-<giftId> reference makes this idempotent.
  if (giftType === "wallet_fund") {
    const amountKobo = Number(gift.base_amount_kobo) > 0 ? Number(gift.base_amount_kobo) : Number(gift.amount_kobo)
    try {
      await creditWalletFundGift(params.redeemerUserId, params.giftId, amountKobo, nativeDB)
    } catch (err) {
      await releaseClaimForGift(params.giftId, params.redeemerUserId, "wallet credit failed", nativeDB)
      throw err
    }
    await finishGiftRedemption(params.giftId, params.redeemerUserId, null, nativeDB)
    await logGiftAttempt(
      { giftId: params.giftId, userId: params.redeemerUserId, ip: params.ip, deviceHash: params.deviceHash, action: "redeem", success: true, detail: "wallet_fund" },
      nativeDB,
    )
    return { success: true, pending: false, message: "The gift has been added to your wallet." }
  }

  // PROVIDER SERVICES. Resolve the provider-side amount from the SAME
  // pricing the creator's purchase would have used. For flexible-amount
  // services the gift stores the plain value in base_amount_kobo.
  const baseAmountKobo = Number(gift.base_amount_kobo) > 0 ? Number(gift.base_amount_kobo) : Number(gift.amount_kobo)
  const quantity = giftType === "exam_pin" ? Math.max(1, Math.min(5, Number(gift.quantity) || 1)) : 1
  let networkOrBiller = (gift.network_or_biller as string | null) ?? ""
  let recipient = ""
  let requestedAmountKobo: number | undefined

  if (giftType === "airtime") {
    // Airtime gifts are network-agnostic: send on the redeemer's confirmed
    // network (validated by the route against the known networks), falling
    // back to the number's detected prefix and finally MTN so the provider
    // always receives a routable network value.
    networkOrBiller = params.networkOverride ?? networkOrBiller ?? ""
    recipient = (params.redeemerPhone ?? "").trim()
    requestedAmountKobo = baseAmountKobo
    if (!networkOrBiller && recipient) networkOrBiller = detectNetwork(recipient) ?? "MTN"
    if (!networkOrBiller) networkOrBiller = "MTN"
  } else if (giftType === "data") {
    // The number the redeemer entered; the plan/network were locked at
    // creation. A prefix mismatch is a UI warning only - ported numbers
    // exist, and the provider has the final say at delivery.
    recipient = (params.redeemerPhone ?? "").trim()
  } else if (giftType === "cable") {
    recipient = (params.redeemerPhone ?? "").trim() // smartcard number rides redeemerPhone
  } else if (giftType === "electricity") {
    recipient = (params.redeemerPhone ?? "").trim() // meter number rides redeemerPhone
    requestedAmountKobo = baseAmountKobo
  } else if (giftType === "exam_pin") {
    recipient = params.redeemerPhone ?? "" // contact phone for the receipt, not a delivery target
  }

  if (!recipient && giftType !== "exam_pin") {
    await releaseClaimForGift(params.giftId, params.redeemerUserId, "missing delivery details", nativeDB)
    return { success: false, pending: false, message: "Delivery details are missing. The gift is available to redeem again." }
  }

  const redeemerTierRow = (await d1Query("SELECT tier FROM users WHERE id = ?", [params.redeemerUserId], nativeDB)).results?.[0]
  const redeemerTier = (redeemerTierRow?.tier as string) === "reseller" ? "reseller" : "retail"

  const pricing = await lookupPrice(
    serviceType as VtuServiceType,
    networkOrBiller,
    (gift.plan_code as string | null) ?? null,
    redeemerTier,
    requestedAmountKobo,
    nativeDB,
  )
  if (!pricing.found) {
    await releaseClaimForGift(params.giftId, params.redeemerUserId, "no provider price configured", nativeDB)
    return { success: false, pending: false, message: "This gift can not be delivered right now (no price configured). Please contact support. Nothing was charged to anyone." }
  }

  // The order is created against the REDEEMER so it shows in their history
  // with the gift note. NO wallet debit happens anywhere below.
  let orderId: string
  try {
    orderId = await createPendingOrder({
      userId: params.redeemerUserId,
      serviceType: serviceType as VtuServiceType,
      networkOrBiller,
      recipient,
      planCode: (gift.plan_code as string | null) ?? null,
      amountKobo: pricing.chargeAmountKobo * quantity,
      baseAmountKobo: pricing.baseAmountKobo * quantity,
      convenienceFeeKobo: pricing.convenienceFeeKobo * quantity,
      pricingTier: pricing.tierUsed,
      giftMessage: `Gift redemption (creator paid upfront)${gift.plan_label ? `: ${gift.plan_label}` : ""}`,
    })
  } catch (err) {
    await releaseClaimForGift(params.giftId, params.redeemerUserId, "order creation failed", nativeDB)
    throw err
  }

  // Link the order to the gift BEFORE attempting fulfillment, so every
  // failure path (this catch, the cron, orphan recovery) can find the gift.
  await linkGiftOrder(params.giftId, params.redeemerUserId, orderId, nativeDB)

  const routerResult = await executeVtuPurchase({
    serviceType: serviceType as VtuServiceType,
    networkOrBiller,
    recipient,
    planCode: (gift.plan_code as string | null) ?? undefined,
    quantity: quantity > 1 ? quantity : undefined,
    amountKobo: pricing.baseAmountKobo * quantity,
    // Distinct reference prefix so support can tell gift redemptions apart
    // in provider dashboards. The gift is prepaid - nothing reconciles this
    // reference against any wallet balance.
    internalReference: `ZPGIFTORD-${orderId}`,
    contactPhone: params.redeemerPhone ?? undefined,
  })

  const finalStatus: "failed" | "pending" | "success" = !routerResult.success
    ? "failed"
    : routerResult.isPending
      ? "pending"
      : "success"

  await finalizeOrder(orderId, {
    status: finalStatus,
    providerUsed: routerResult.providerUsed,
    providerReference: routerResult.providerReference,
    deliveredData: routerResult.deliveredData,
    attempts: routerResult.attempts,
    failureReason: finalStatus === "failed" ? routerResult.message : undefined,
    actualProviderCostKobo: routerResult.providerCostKobo,
  })

  if (finalStatus === "failed") {
    // Provider refused: release the claim. The creator's money stays in the
    // gift, nobody is refunded, and the code can be redeemed again.
    await releaseClaimForGift(params.giftId, params.redeemerUserId, routerResult.message ?? "provider failed", nativeDB)
    await logGiftAttempt(
      { giftId: params.giftId, userId: params.redeemerUserId, ip: params.ip, deviceHash: params.deviceHash, action: "redeem_fail", success: false, detail: routerResult.message },
      nativeDB,
    )
    return {
      success: false,
      pending: false,
      message: `${routerResult.message ?? "The provider could not deliver this gift."} The gift is still available - you can try again.`,
    }
  }

  // Success or pending: the gift is consumed. For a pending order the gift
  // STAYS 'redeemed' with its order id - if the provider later reports the
  // order failed, the reconciliation paths reopen the gift instead of
  // refunding the redeemer's wallet (the money is the creator's, and the
  // redeemer never paid anything).
  await finishGiftRedemption(params.giftId, params.redeemerUserId, orderId, nativeDB)
  await logGiftAttempt(
    { giftId: params.giftId, userId: params.redeemerUserId, ip: params.ip, deviceHash: params.deviceHash, action: "redeem", success: true, detail: `${giftType}:${orderId}` },
    nativeDB,
  )

  return {
    success: true,
    pending: finalStatus === "pending",
    orderId,
    deliveredData: finalStatus === "success" ? routerResult.deliveredData : undefined,
    message:
      finalStatus === "pending"
        ? "Your gift is being delivered. It will show as completed in your history shortly."
        : "Your gift has been delivered.",
  }
}
