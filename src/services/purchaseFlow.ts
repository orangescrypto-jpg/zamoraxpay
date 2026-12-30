// src/services/purchaseFlow.ts
// One shared orchestration function for every VTU service route
// (airtime, data, cable, electricity, exam_pin, epin, betting). Each
// route just validates its own input shape and calls this - so the
// debit → route → refund-on-failure → email logic lives in exactly
// one place instead of being copy-pasted seven times.

import { isNumberBlocked } from "@/src/services/blockedNumbers"
import { randomUUID } from "crypto"
import { lookupPrice, listPlanGroups } from "@/src/services/pricing"
import { createPendingOrder, finalizeOrder } from "@/src/services/vtuOrders"
import { debitWallet, refundWallet } from "@/src/services/wallet"
import { executeVtuPurchase } from "@/src/services/vtuRouter"
import { getVtuAdapter } from "@/src/services/providers/vtu/registry"
import { getVtuProviderCredentials } from "@/src/services/config"
import { hasLiveRoute } from "@/src/services/providerPlanMappings"
import { checkPinWithLimit } from "@/src/services/pinGuard"
import { d1Query } from "@/lib/d1"
import { runAfterResponse } from "@/lib/afterResponse"
import { sendPurchaseReceiptEmail } from "@/src/services/email"
import { isFeatureEnabled } from "@/src/services/config"
import { awardCashbackForOrder } from "@/src/services/cashback"
import { maybeAwardReferralBonus } from "@/src/services/referral"
import { maybeAwardAmbassadorCommission } from "@/src/services/ambassador"
import { claimBestCoupon, linkCouponToOrder, releaseCoupon } from "@/src/services/spinVouchers"
import { redeemPromoCode, releasePromoForOrder, validatePromoCode } from "@/src/services/promoCodes"
import { detectNetwork, matchesSelectedNetwork } from "@/lib/networkDetect"
import type { VtuServiceType } from "@/src/types"
import type { VtuDeliveredData } from "@/src/services/providers/vtu/types"

export interface PurchaseFlowParams {
  userId: string
  serviceType: VtuServiceType
  networkOrBiller: string
  recipient: string
  planCode?: string | null // exam_pin: pin type ("registration" | "result_checker") / epin: denomination ("100" | "200" | "500")
  quantity?: number // exam_pin and epin only - number of PINs to purchase
  requestedAmountKobo?: number // for flexible-amount services (airtime, electricity, betting)
  transactionPin: string
  isAutoReload?: boolean
  autoReloadRuleId?: string
  // RETENTION FEATURE — admin promo code the customer typed at checkout.
  // Validated server-side here; a code that expired/was capped between
  // preview and purchase fails SOFT (no discount, purchase continues at
  // full price) so a coupon problem can never block paying a bill.
  promoCode?: string
  // RETENTION FEATURE — data gifting: optional note stored on the order
  // when this purchase is explicitly a gift for the recipient number.
  giftMessage?: string
  // Price the customer saw on the buy page for this exact planCode.
  // If the resolved price at purchase time doesn't match (plan was
  // repriced, or the row backing it changed between page-load and
  // submit), the purchase is NOT charged - it's reported back as
  // requiresPriceConfirmation so the frontend can show the new price
  // and let the customer explicitly confirm before anything is
  // charged. Optional so existing callers that don't send it keep
  // working exactly as before (no confirmation gate).
  expectedPriceKobo?: number
  // Explicit "yes, charge this network anyway" from the customer,
  // after seeing requiresNetworkConfirmation on a prior response for
  // this exact (networkOrBiller, recipient) pair. Only meaningful for
  // airtime/data - see step 3d below.
  confirmNetworkMismatch?: boolean
}

export interface PurchaseFlowResult {
  success: boolean
  orderId?: string
  message: string
  chargedAmountKobo?: number
  newBalanceKobo?: number
  cashbackEarnedKobo?: number
  // Spin & Win: how much a discount coupon (won on the spin) took off this purchase, in kobo.
  // 0 / absent when no coupon applied. chargedAmountKobo is already the discounted amount.
  couponDiscountKobo?: number
  // RETENTION FEATURE — how much the customer's own promo code took off
  // this purchase, in kobo. chargedAmountKobo is already the discounted amount.
  promoDiscountKobo?: number
  deliveredData?: VtuDeliveredData
  // True when the provider accepted the order but hasn't confirmed
  // actual delivery yet - order is saved as "pending", cashback/referral
  // held, and the reconciliation cron will resolve it. The frontend
  // should show this as "processing", not "successful".
  isPending?: boolean
  // True when expectedPriceKobo was sent and didn't match the price
  // just resolved for this exact planCode - nothing was charged, no
  // order/pending record was created. actualPriceKobo is what it would
  // cost now; the caller should show that and let the customer
  // explicitly resubmit (with expectedPriceKobo = actualPriceKobo) to
  // proceed at the new price.
  requiresPriceConfirmation?: boolean
  actualPriceKobo?: number
  // True when the exact planCode the customer picked has NO live
  // provider right now (checked BEFORE debit - see hasLiveRoute).
  // suggestedPlanCode/suggestedPriceKobo, when present, is the next-
  // cheapest sibling variant (same size+validity+network, different
  // category) that IS currently live - the caller shows "Awoof
  // unavailable, Standard is ₦109 instead - continue?" and only
  // resubmits (with planCode = suggestedPlanCode and
  // expectedPriceKobo = suggestedPriceKobo) on explicit confirmation.
  // Nothing is charged and no order is created when this fires.
  planUnavailable?: boolean
  suggestedPlanCode?: string
  suggestedPriceKobo?: number
  // True when the recipient number's detected network doesn't match
  // networkOrBiller for airtime/data - nothing charged yet. The caller
  // must resubmit with confirmNetworkMismatch: true to actually pay
  // for this exact (network, recipient) pair. This is the server-side
  // backstop for the frontend's dismissible mismatch warning - money
  // sent to the wrong network's airtime/data is not recoverable via
  // refund, so the gate lives here too, not only in the UI.
  requiresNetworkConfirmation?: boolean
  detectedNetwork?: string | null
}

export async function runPurchaseFlow(params: PurchaseFlowParams): Promise<PurchaseFlowResult> {
  // 1. Feature flag gate - admin can disable any service instantly.
  const flagKey = `service_${params.serviceType}`
  if (!(await isFeatureEnabled(flagKey))) {
    return { success: false, message: "This service is currently unavailable. Please try again later." }
  }

  // 2. Verify transaction PIN.
  const userResult = await d1Query("SELECT * FROM users WHERE id = ?", [params.userId])
  const user = userResult.results?.[0]
  if (!user) return { success: false, message: "User not found" }
  // Admin blocked-numbers list — also covers bulk runs and any non-HTTP caller.
  if (await isNumberBlocked(user.phone)) {
    return { success: false, message: "Purchases are disabled on this account. Please contact support." }
  }
  // The RECIPIENT is checked too, for the services whose recipient IS a
  // phone number. The account-level check above only stops the blocked
  // person's OWN account from buying — it did nothing to stop them (or
  // anyone else) topping up the blocked number itself from a SECOND
  // account, which is exactly how a banned number kept receiving purchases.
  // Cable/IUC numbers, meter numbers and betting IDs are deliberately NOT
  // checked: they aren't phone numbers, and a coincidental digit match
  // against the blocklist would refuse a legitimate bill payment.
  if (
    (params.serviceType === "airtime" || params.serviceType === "data") &&
    (await isNumberBlocked(params.recipient))
  ) {
    return { success: false, message: "This phone number cannot receive purchases on ZamoraxPay. Please contact support." }
  }
  if (!user.transaction_pin_hash) {
    return { success: false, message: "Please set a transaction PIN before making purchases" }
  }
  // Rate-limited: 5 wrong attempts locks the PIN for 30 minutes. Uses
  // atomic attempt reservation, so parallel guesses cannot bypass it.
  const pinCheck = await checkPinWithLimit(params.userId, params.transactionPin, user.transaction_pin_hash)
  if (!pinCheck.ok) {
    return { success: false, message: pinCheck.message }
  }

  // 3. Resolve price (admin-configured, tier-aware).
  //
  // exam_pin and epin are both plan-coded like data/cable: plan_code
  // carries the pin type ("registration" | "result_checker") for
  // exam_pin, or the denomination ("100" | "200" | "500") for epin -
  // priced per-unit per network/exam-body + plan_code via pricing_rules.
  const pricing = await lookupPrice(
    params.serviceType,
    params.networkOrBiller,
    params.planCode ?? null,
    user.tier,
    params.requestedAmountKobo,
  )
  if (!pricing.found) {
    return { success: false, message: "No price configured for this selection. Please contact support." }
  }

  const isQuantityService = params.serviceType === "exam_pin" || params.serviceType === "epin"
  const quantity = isQuantityService ? Math.max(1, params.quantity ?? 1) : 1
  if (quantity > 1) {
    pricing.baseAmountKobo *= quantity
    pricing.chargeAmountKobo *= quantity
    pricing.convenienceFeeKobo *= quantity
  }

  // 3b. Price-confirmation gate. Only applies when the caller sent
  // expectedPriceKobo (i.e. the buy page knows the price it showed).
  // Checked BEFORE any order is created or wallet debited - a mismatch
  // here means the customer sees the new price and must resubmit to
  // actually pay it, never gets silently charged more than they agreed to.
  if (
    params.expectedPriceKobo !== undefined &&
    params.expectedPriceKobo !== pricing.chargeAmountKobo
  ) {
    return {
      success: false,
      message: "This plan's price has changed since you loaded the page. Please confirm the new price to continue.",
      requiresPriceConfirmation: true,
      actualPriceKobo: pricing.chargeAmountKobo,
    }
  }

  // 3d. Network-match gate - airtime/data only, checked BEFORE any
  // order is created or wallet debited. Airtime/data sent to the
  // wrong network is delivered correctly (to that network) and is not
  // refundable - it's not a failed transaction, it's money spent on
  // the wrong thing. The frontend already warns on a detected
  // mismatch, but that warning is a dismissible confirm() dialog and
  // can be tapped past by accident, or bypassed entirely by any
  // non-UI caller - so the same check is enforced here too. Only
  // fires on a *confident* mismatch (unrecognized/ported prefixes are
  // let through, same as the frontend) and only blocks once: the
  // caller resubmits with confirmNetworkMismatch: true to proceed.
  if (
    (params.serviceType === "airtime" || params.serviceType === "data") &&
    !params.confirmNetworkMismatch &&
    !matchesSelectedNetwork(params.recipient, params.networkOrBiller as any)
  ) {
    return {
      success: false,
      message: `This number looks like it's on ${detectNetwork(params.recipient)}, not ${params.networkOrBiller}. Confirm to purchase for ${params.networkOrBiller} anyway.`,
      requiresNetworkConfirmation: true,
      detectedNetwork: detectNetwork(params.recipient),
    }
  }

  // 3c. Pre-debit liveness check - plan-coded services only, and only
  // when a planCode is actually present. Catches "the only provider
  // for this exact plan just went down" BEFORE any money moves, so a
  // sibling category can be offered instead of debit → router-fails →
  // refund, which would otherwise be the customer's only signal that
  // something else is available. Deliberately narrow: this suggests a
  // DIFFERENT plan_code (a different category, e.g. Awoof -> Standard)
  // for the customer to explicitly accept - it never silently
  // substitutes one itself, for the same activation-behavior reasons
  // categories are kept separate everywhere else in this codebase.
  if (
    params.planCode &&
    (params.serviceType === "data" || params.serviceType === "cable") &&
    !(await hasLiveRoute(params.serviceType, params.networkOrBiller, params.planCode))
  ) {
    const groups = await listPlanGroups(params.serviceType, params.networkOrBiller, user.tier)
    const group = groups.find((g) => g.variants.some((v) => v.planCode === params.planCode))
    const alternative = group?.variants.find((v) => v.planCode !== params.planCode)

    if (alternative) {
      return {
        success: false,
        message: `This plan is currently unavailable. ${alternative.category} is available at ₦${(alternative.priceKobo / 100).toLocaleString()} - confirm to continue with that instead.`,
        planUnavailable: true,
        suggestedPlanCode: alternative.planCode,
        suggestedPriceKobo: alternative.priceKobo,
      }
    }
    // No live sibling either - fall through to the normal flow, which
    // will debit, let the router fail as usual, and auto-refund. Not
    // returning early here on purpose: a stale/incomplete provider-
    // mapping read shouldn't block a purchase that might still
    // succeed - the router is the actual source of truth on attempt.
  }

  // 3e-PRE. RETENTION FEATURE — customer-entered promo code. Validated
  // here (server-side, never trusting the checkout preview) and applied
  // to the charge. Runs BEFORE the auto spin coupon below so the two
  // never stack: a code the customer deliberately typed wins, otherwise
  // an eligible spin coupon auto-applies as before. A code that expired
  // or hit a cap between checkout preview and purchase fails SOFT - no
  // discount, the bill still gets paid at full price. The actual
  // redemption row is only written once the order exists (see step 4).
  let promoId: string | null = null
  let promoDiscountKobo = 0
  if (params.promoCode && params.promoCode.trim()) {
    try {
      const validation = await validatePromoCode({
        userId: params.userId,
        code: params.promoCode,
        serviceType: params.serviceType,
        amountKobo: pricing.chargeAmountKobo,
      })
      if (validation.valid && validation.promoCodeId && validation.discountKobo && validation.discountKobo > 0) {
        promoId = validation.promoCodeId
        promoDiscountKobo = validation.discountKobo
        pricing.chargeAmountKobo -= promoDiscountKobo
      }
    } catch (err) {
      // A promo problem must never block paying a bill.
      console.error("[purchaseFlow] promo code lookup failed:", err)
    }
  }

  // 3e. Spin & Win discount coupon. If the customer has a "% off your next purchase"
  // coupon from the spin that fits this purchase, it is applied automatically. This runs
  // AFTER the price-confirmation gate above (so the price shown on the buy page is still
  // the undiscounted one) and immediately before the order is created. The coupon is
  // claimed atomically (once only) and attached to the order below; if the order fails
  // for any reason, vtuOrders.ts puts the coupon back so it is never lost.
  // Skipped when a customer promo code already discounted this purchase (3e-PRE) so
  // the two discounts never stack.
  let couponId: string | null = null
  let couponDiscountKobo = 0
  if (promoDiscountKobo === 0) {
    try {
      const coupon = await claimBestCoupon({
        userId: params.userId,
        serviceType: params.serviceType,
        chargeAmountKobo: pricing.chargeAmountKobo,
      })
      if (coupon) {
        couponId = coupon.id
        couponDiscountKobo = coupon.discountKobo
        pricing.chargeAmountKobo -= coupon.discountKobo
      }
    } catch (err) {
      // The spin tables may not exist yet, or the lookup failed - a coupon problem must never block a purchase.
      console.error("[purchaseFlow] coupon lookup failed:", err)
    }
  }

  // 4. Create the pending order record.
  let orderId: string
  try {
    orderId = await createPendingOrder({
      userId: params.userId,
      serviceType: params.serviceType,
      networkOrBiller: params.networkOrBiller,
      recipient: params.recipient,
      planCode: params.planCode ?? null,
      amountKobo: pricing.chargeAmountKobo,
      baseAmountKobo: pricing.baseAmountKobo,
      convenienceFeeKobo: pricing.convenienceFeeKobo,
      pricingTier: pricing.tierUsed,
      isAutoReload: params.isAutoReload,
      autoReloadRuleId: params.autoReloadRuleId,
      // RETENTION FEATURE (data gifting): stored best-effort by
      // createPendingOrder - see vtuOrders.ts for why it must never
      // break the INSERT itself.
      giftMessage: params.giftMessage,
    })
  } catch (err) {
    if (couponId) await releaseCoupon(couponId).catch(() => undefined)
    throw err
  }
  if (couponId) await linkCouponToOrder(couponId, orderId).catch((err) => console.error("[purchaseFlow] coupon link failed:", err))

  // RETENTION FEATURE — redeem the promo code now that the order exists
  // (order_id is the UNIQUE key, so exactly one redemption per order).
  // If the code was capped/consumed between checkout preview and here,
  // the purchase continues at FULL price: the discount goes back on the
  // charge and the already-created order row is corrected before the
  // wallet is debited, so the money math stays exact.
  if (promoId) {
    const redeemed = await redeemPromoCode({
      promoCodeId: promoId,
      userId: params.userId,
      orderId,
      discountKobo: promoDiscountKobo,
    }).catch((err) => {
      console.error("[purchaseFlow] promo redemption failed:", err)
      return false
    })
    if (!redeemed) {
      promoId = null
      pricing.chargeAmountKobo += promoDiscountKobo
      promoDiscountKobo = 0
      await d1Query("UPDATE vtu_orders SET amount_kobo = ? WHERE id = ?", [pricing.chargeAmountKobo, orderId]).catch((err) =>
        console.error("[purchaseFlow] promo fallback amount correction failed:", orderId, err),
      )
    }
  }

  // 5. Debit wallet BEFORE attempting fulfillment (never let a user's
  // balance and their order fulfillment race each other).
  const debitReference = `ZPORD-${orderId}`
  const debit = await debitWallet({
    userId: params.userId,
    amountKobo: pricing.chargeAmountKobo,
    type: "purchase",
    reference: debitReference,
    relatedOrderId: orderId,
  })

  if (!debit.success) {
    await finalizeOrder(orderId, {
      status: "failed",
      providerUsed: null,
      providerReference: null,
      attempts: [],
      failureReason: debit.message,
    })
    // Failed orders release their coupon AND promo redemption (the
    // customer keeps neither the discount nor a used slot).
    if (promoId) await releasePromoForOrder(orderId).catch(() => undefined)
    return { success: false, message: debit.message ?? "Insufficient wallet balance", orderId }
  }

  // 6. Run the VTU fallback router - sequential, priority-ordered.
  const routerResult = await executeVtuPurchase({
    serviceType: params.serviceType,
    networkOrBiller: params.networkOrBiller,
    recipient: params.recipient,
    planCode: params.planCode ?? undefined,
    quantity: isQuantityService ? quantity : undefined,
    amountKobo: pricing.baseAmountKobo,
    internalReference: debitReference,
    // Optional - only a couple of adapters (e.g. VTUGate electricity)
    // need an SMS-receipt phone number for non-airtime purchases.
    // Falls back to undefined if the account somehow has no phone on
    // file; adapters that don't need it simply ignore the field, and
    // the ones that do (VTUGate) fall back to a placeholder themselves
    // rather than failing the purchase over a missing contact number.
    contactPhone: user.phone ?? undefined,
  })

  // A router success with isPending means the provider accepted the
  // order but hasn't confirmed actual delivery - the customer must
  // NOT be told "successful" yet, and cashback/referral must wait
  // until the reconciliation sweep resolves this to a real outcome.
  //
  // ClubKonnect's submit response only ever confirms ORDER_RECEIVED,
  // never the real outcome (see clubkonnect.ts's purchase() comment) -
  // so every ClubKonnect order starts pending by provider design, not
  // by a bug here. In practice ClubKonnect usually finalizes within a
  // few seconds, so one quick requery right now resolves the common
  // case immediately instead of leaving the order "pending" until an
  // admin clicks Run Reconciliation. If ClubKonnect is still genuinely
  // processing after this one check, the order stays "pending" exactly
  // as before and the admin sweep remains the backstop - this is only
  // ever a shortcut, never a replacement for it.
  let finalStatus: "failed" | "pending" | "success" = !routerResult.success
    ? "failed"
    : routerResult.isPending
      ? "pending"
      : "success"
  let deliveredData = routerResult.deliveredData
  let failureMessage = routerResult.success ? undefined : routerResult.message

  if (finalStatus === "pending" && routerResult.providerUsed === "clubkonnect" && routerResult.providerReference) {
    const quickCheck = await quickRequeryClubkonnect(routerResult.providerReference)
    if (quickCheck?.status === "success") {
      finalStatus = "success"
      if (quickCheck.deliveredData) deliveredData = quickCheck.deliveredData
    } else if (quickCheck?.status === "failed") {
      finalStatus = "failed"
      failureMessage = quickCheck.message || "ClubKonnect reported this order failed"
    }
    // quickCheck.status === "pending" (or the check itself errored,
    // quickCheck undefined) - leave finalStatus as "pending", same as
    // before this shortcut existed.
  }

  const isPending = finalStatus === "pending"

  await finalizeOrder(orderId, {
    status: finalStatus,
    providerUsed: routerResult.providerUsed,
    providerReference: routerResult.providerReference,
    deliveredData,
    attempts: routerResult.attempts,
    failureReason: finalStatus === "failed" ? failureMessage : undefined,
    // Real cost of whichever provider actually fulfilled this order -
    // independent of pricing.baseAmountKobo (the plan-level pricing
    // basis). This is what the admin margin view compares against
    // pricing.chargeAmountKobo to show real per-order profit/loss.
    actualProviderCostKobo: routerResult.providerCostKobo,
  })

  // Same safeguard the reconciliation cron applies when IT resolves a
  // pending order: ClubKonnect's requery can confirm "success" for an
  // exam_pin/electricity order without the PIN/token actually riding
  // along in that response. Since our quick requery above resolves the
  // order right here instead of going through the cron's resolve phase,
  // we must flag the same review case ourselves - otherwise this one
  // narrow case would silently look complete with nothing to deliver.
  if (
    finalStatus === "success" &&
    routerResult.providerUsed === "clubkonnect" &&
    (params.serviceType === "exam_pin" || params.serviceType === "electricity") &&
    !deliveredData
  ) {
    await d1Query(
      `UPDATE vtu_orders SET failure_reason = ?, updated_at = datetime('now')
        WHERE id = ? AND (delivered_data IS NULL OR delivered_data = '')`,
      [
        `NEEDS_REVIEW: delivered as success but no PIN/token arrived from clubkonnect (quick requery carried none). Retrieve it from the provider dashboard and deliver to the customer.`,
        orderId,
      ],
    ).catch((err) => console.error("[purchaseFlow] review flag failed:", orderId, err))
  }

  // 7. If the order ended up "failed" - whether the provider rejected
  // it outright, or (ClubKonnect) our quick requery above found it had
  // actually failed - auto-refund the wallet, no manual intervention
  // needed. If the order succeeded, award cashback instead
  // (admin-controlled: min amount, percentage/flat, cap). Branches on
  // finalStatus, not routerResult.success, because the quick requery
  // can flip a ClubKonnect order from "accepted" to a confirmed
  // failure before we ever get here.
  let newBalanceKobo = debit.newBalanceKobo
  let cashbackEarnedKobo = 0
  if (finalStatus === "failed") {
    const refund = await refundWallet({
      userId: params.userId,
      amountKobo: pricing.chargeAmountKobo,
      reference: `ZPREF-${orderId}`,
      relatedOrderId: orderId,
    })
    newBalanceKobo = refund.newBalanceKobo
    // The order failed - give the promo redemption back (same contract
    // as the spin coupon restore inside finalizeOrder).
    if (promoId) await releasePromoForOrder(orderId).catch(() => undefined)
  } else if (isPending) {
    // Debit stands (provider accepted the order - do not refund a
    // request that's genuinely in flight). Cashback and referral are
    // held until the reconciliation cron confirms delivery, so a
    // provider that never actually delivers can't still pay out
    // rewards on it.
  } else {
    const cashback = await awardCashbackForOrder({
      userId: params.userId,
      orderId,
      purchaseAmountKobo: pricing.chargeAmountKobo,
    })
    if (cashback.eligible) {
      cashbackEarnedKobo = cashback.amountKobo
      newBalanceKobo = newBalanceKobo + cashback.amountKobo
    }

    // Fire-and-forget-safe (awaited, but errors here shouldn't fail the
    // purchase response) - checks if this was the referred user's
    // first successful order and pays the referrer if so.
    await maybeAwardReferralBonus(params.userId).catch((err) =>
      console.error("[purchaseFlow] Referral bonus award failed:", err),
    )
    // Ambassador Program: ongoing % commission on every successful
    // purchase by a referred user whose referrer is an approved
    // ambassador. Same non-blocking contract as the flat bonus above -
    // never throws, idempotent per order.
    await maybeAwardAmbassadorCommission(params.userId, orderId, pricing.chargeAmountKobo).catch((err) =>
      console.error("[purchaseFlow] Ambassador commission award failed:", err),
    )
  }

  // 8. Fire-and-forget receipt email. Not sent for a pending order -
  // the reconciliation cron sends it once the outcome is actually known,
  // so the customer never gets a premature "successful" or "failed" email.
  // Wrapped in runAfterResponse: on Cloudflare Workers a bare floating
  // promise can be terminated the moment the response returns (silently
  // dropping the email); waitUntil keeps it alive within the same
  // invocation. In dev/non-Workers runAfterResponse just awaits inline.
  // finalStatus, not routerResult.success, below too - same reason as
  // the refund/cashback branch above: the quick ClubKonnect requery
  // can turn an "accepted" router result into a confirmed failure.
  const succeeded = finalStatus === "success"

  if (user.email && !isPending) {
    runAfterResponse(() =>
      sendPurchaseReceiptEmail(user.email, {
        serviceType: params.serviceType,
        recipient: params.recipient,
        amountNaira: pricing.chargeAmountKobo / 100,
        status: succeeded ? "success" : "failed",
      }).catch((err) => console.error("[purchaseFlow] Receipt email failed:", err)),
    )
  }

  return {
    success: succeeded,
    orderId,
    message: isPending
      ? "Your order has been received and is processing. We'll update you shortly."
      : succeeded
        ? cashbackEarnedKobo > 0
          ? `Purchase successful - you earned ₦${(cashbackEarnedKobo / 100).toLocaleString()} cashback`
          : promoDiscountKobo > 0
            ? `Purchase successful - your promo code saved you ₦${(promoDiscountKobo / 100).toLocaleString()}`
            : couponDiscountKobo > 0
              ? `Purchase successful - your spin coupon saved you ₦${(couponDiscountKobo / 100).toLocaleString()}`
              : "Purchase successful"
        : `${failureMessage ?? routerResult.message} Your wallet has been refunded.`,
    chargedAmountKobo: pricing.chargeAmountKobo,
    newBalanceKobo,
    cashbackEarnedKobo,
    couponDiscountKobo,
    promoDiscountKobo,
    deliveredData: succeeded ? deliveredData : undefined,
    isPending,
  }
}

// One quick requery of ClubKonnect's own order-status endpoint, used
// only right after a purchase that came back pending - see the
// purchase-flow comment above for why. Deliberately NOT a loop/poll:
// a single extra round-trip (plus whatever retry fetchWithRetry already
// does inside checkStatus) is cheap enough to run inline on every
// ClubKonnect order; repeatedly polling here would turn one customer
// request into an open-ended wait and belongs in the reconciliation
// sweep instead, not in the purchase request itself. Never throws -
// any failure here just leaves the order exactly as pending as before
// this shortcut existed.
async function quickRequeryClubkonnect(
  providerReference: string,
): Promise<{ status: "success" | "failed" | "pending"; message?: string; deliveredData?: VtuDeliveredData } | undefined> {
  try {
    const adapter = getVtuAdapter("clubkonnect")
    if (!adapter) return undefined
    const credentials = await getVtuProviderCredentials("clubkonnect")
    return await adapter.checkStatus(providerReference, credentials)
  } catch (err) {
    console.error("[purchaseFlow] ClubKonnect quick requery failed:", err)
    return undefined
  }
}
