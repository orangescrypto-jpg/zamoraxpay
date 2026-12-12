// src/services/purchaseFlow.ts
// One shared orchestration function for every VTU service route
// (airtime, data, cable, electricity, exam_pin, epin, betting). Each
// route just validates its own input shape and calls this - so the
// debit → route → refund-on-failure → email logic lives in exactly
// one place instead of being copy-pasted seven times.

import { randomUUID } from "crypto"
import { lookupPrice, listPlanGroups } from "@/src/services/pricing"
import { createPendingOrder, finalizeOrder } from "@/src/services/vtuOrders"
import { debitWallet, refundWallet } from "@/src/services/wallet"
import { executeVtuPurchase } from "@/src/services/vtuRouter"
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
  const userResult = await d1Query("SELECT transaction_pin_hash, tier, email, full_name, phone FROM users WHERE id = ?", [
    params.userId,
  ])
  const user = userResult.results?.[0]
  if (!user) return { success: false, message: "User not found" }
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

  // 3e. Spin & Win discount coupon. If the customer has a "% off your next purchase"
  // coupon from the spin that fits this purchase, it is applied automatically. This runs
  // AFTER the price-confirmation gate above (so the price shown on the buy page is still
  // the undiscounted one) and immediately before the order is created. The coupon is
  // claimed atomically (once only) and attached to the order below; if the order fails
  // for any reason, vtuOrders.ts puts the coupon back so it is never lost.
  let couponId: string | null = null
  let couponDiscountKobo = 0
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
    })
  } catch (err) {
    if (couponId) await releaseCoupon(couponId).catch(() => undefined)
    throw err
  }
  if (couponId) await linkCouponToOrder(couponId, orderId).catch((err) => console.error("[purchaseFlow] coupon link failed:", err))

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
  // until the reconciliation cron resolves this to a real outcome.
  const isPending = routerResult.success && routerResult.isPending
  await finalizeOrder(orderId, {
    status: !routerResult.success ? "failed" : isPending ? "pending" : "success",
    providerUsed: routerResult.providerUsed,
    providerReference: routerResult.providerReference,
    deliveredData: routerResult.deliveredData,
    attempts: routerResult.attempts,
    failureReason: routerResult.success ? undefined : routerResult.message,
    // Real cost of whichever provider actually fulfilled this order -
    // independent of pricing.baseAmountKobo (the plan-level pricing
    // basis). This is what the admin margin view compares against
    // pricing.chargeAmountKobo to show real per-order profit/loss.
    actualProviderCostKobo: routerResult.providerCostKobo,
  })

  // 7. If every provider failed, auto-refund the wallet - no manual
  // intervention needed. If the order succeeded, award cashback
  // instead (admin-controlled: min amount, percentage/flat, cap).
  let newBalanceKobo = debit.newBalanceKobo
  let cashbackEarnedKobo = 0
  if (!routerResult.success) {
    const refund = await refundWallet({
      userId: params.userId,
      amountKobo: pricing.chargeAmountKobo,
      reference: `ZPREF-${orderId}`,
      relatedOrderId: orderId,
    })
    newBalanceKobo = refund.newBalanceKobo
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
  if (user.email && !isPending) {
    runAfterResponse(() =>
      sendPurchaseReceiptEmail(user.email, {
        serviceType: params.serviceType,
        recipient: params.recipient,
        amountNaira: pricing.chargeAmountKobo / 100,
        status: routerResult.success ? "success" : "failed",
      }).catch((err) => console.error("[purchaseFlow] Receipt email failed:", err)),
    )
  }

  return {
    success: routerResult.success,
    orderId,
    message: isPending
      ? "Your order has been received and is processing. We'll update you shortly."
      : routerResult.success
        ? cashbackEarnedKobo > 0
          ? `Purchase successful - you earned ₦${(cashbackEarnedKobo / 100).toLocaleString()} cashback`
          : couponDiscountKobo > 0
            ? `Purchase successful - your spin coupon saved you ₦${(couponDiscountKobo / 100).toLocaleString()}`
            : "Purchase successful"
        : `${routerResult.message} Your wallet has been refunded.`,
    chargedAmountKobo: pricing.chargeAmountKobo,
    newBalanceKobo,
    cashbackEarnedKobo,
    couponDiscountKobo,
    deliveredData: routerResult.success ? routerResult.deliveredData : undefined,
    isPending,
  }
}
