// app/(dashboard)/dashboard/services/data/page.tsx
"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { useAuth } from "@/hooks/useAuth"
import { useAuthCachedFetch } from "@/hooks/useCachedFetch"
import { useOrderStatusPolling } from "@/hooks/useOrderStatusPolling"
import { useWalletBalance } from "@/hooks/useWalletBalance"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { ResultBanner } from "@/components/ui/result-banner"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { normalizeNgPhone } from "@/lib/phoneNormalize"
import { pushRecentPhone } from "@/lib/recentPhones"
import { recordQuickBuy } from "@/lib/quickBuyStore"
import { savePurchaseDraft, loadPurchaseDraft, clearPurchaseDraft, type PurchaseDraft } from "@/lib/purchaseDraft"
import { queueFailedPurchase } from "@/lib/purchaseQueue"
import PurchaseRetryBanner, { notifyPurchaseQueueChanged } from "@/components/shared/PurchaseRetryBanner"
import PurchaseDraftBanner from "@/components/shared/PurchaseDraftBanner"
import { isNetworkFailure } from "@/lib/networkFailure" 
import { detectNetwork, matchesSelectedNetwork, type NetworkName } from "@/lib/networkDetect"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { NetworkPicker } from "@/components/dashboard/NetworkPicker"
import { PlanCard, bestValueCodeAmong } from "@/components/dashboard/PlanCard"
import { DataBalanceCheck } from "@/components/ui/data-balance-check"
import { PromoCodeField, type ValidatedPromo } from "@/components/dashboard/PromoCodeField"
import { GiftMessageField, GiftShareButton, giftShareText } from "@/components/dashboard/GiftMessageField"
// Shared plan display helpers now live in lib/dataPlanHelpers.ts so the
// gift DataPlanPicker renders plans exactly the same way. Same functions,
// same behavior - just one copy instead of two.
import {
  type PlanGroup,
  type PlanVariant,
  type ValidityBucket,
  BUCKET_LABELS,
  BUCKET_ORDER,
  CATEGORY_LABELS,
  bucketFor,
  bucketOfGroupSafe,
  validityDaysFromPlanCode,
  labelFromPlanCode,
  sizeMbFromPlanCode,
  validityChipFromPlanCode,
  categoryLabel,
} from "@/lib/dataPlanHelpers"

const NETWORKS: NetworkName[] = ["MTN", "Airtel", "Glo", "9mobile"]

export default function DataPage() {
  const { user } = useAuth()
  // Deep-link support (retention feature): /dashboard/services/data?network=MTN&phone=0801...
  // Pre-fills the form from saved-beneficiary "Buy" buttons and
  // dashboard quick-buy cards - same contract the airtime page accepts.
  const searchParams = useSearchParams()
  const [network, setNetwork] = useState(NETWORKS[0])
  const [phone, setPhone] = useState("")
  // Pre-fill with the user's own registered number for the common case
  // (buying for self) - still a plain editable input, so switching to
  // someone else's number just means typing over it.
  useEffect(() => {
    if (user?.phone && phone === "") setPhone(user.phone)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.phone])
  // Deep-link params win over the own-number prefill: an explicit
  // ?phone= in the URL means the user tapped "Buy" FOR that number.
  // Plan code that should be selected once the network's plan list
  // loads: fed by queued-retry links (?plan=) and by draft resume.
  // Applied in the effect AFTER the auto-select effect below, so it
  // wins over the "first plan" default.
  const pendingPlanRef = useRef<string | null>(null)

  useEffect(() => {
    const n = searchParams.get("network")
    if (n && (NETWORKS as string[]).includes(n)) setNetwork(n as NetworkName)
    const ph = searchParams.get("phone")
    if (ph) setPhone(normalizeNgPhone(ph))
    const plan = searchParams.get("plan")
    if (plan) pendingPlanRef.current = plan
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])

  // RETENTION FEATURE (draft/resume): offer to continue the last
  // half-filled data form saved on this device (network, number, plan).
  const [draftBanner, setDraftBanner] = useState<PurchaseDraft | null>(null)
  useEffect(() => {
    const hasDeepLink = searchParams.get("network") || searchParams.get("phone") || searchParams.get("plan")
    if (hasDeepLink) return
    const draft = loadPurchaseDraft("data")
    if (draft && (draft.phone || draft.planCode)) setDraftBanner(draft)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // groups/plansLoading/plansError now come from useAuthCachedFetch above
  // (cache-first, per-network localStorage key) instead of local state.
  const [bucket, setBucket] = useState<ValidityBucket>("daily")
  const [groupKey, setGroupKey] = useState("")
  const [planCode, setPlanCode] = useState("")
  // Type (category) is now its own top-level dropdown, selected before
  // the plan itself - mirrors Inlomax's Type -> Plan two-step flow
  // instead of picking a plan first and category as an afterthought.
  const [category, setCategory] = useState("")
  const [pin, setPin] = useState("")
  const [loading, setLoading] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [result, setResult] = useState<{
    success: boolean
    message: string
    /** Set when the order is pending - drives the live status poller. */
    orderId?: string
    isPending?: boolean
  } | null>(null)
  // LIVE STATUS (audit finding: no live purchase status): when a
  // purchase returns isPending, poll /api/vtu/order-status with a
  // gentle backoff until the order resolves, and update the banner in
  // place - the user watches it flip from "Processing" to
  // "Successful/Failed" instead of a static message they must refresh.
  const authHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token ?? ""}` }
  }, [])
  const { order: polledOrder, polling: statusPolling, timedOut: statusTimedOut } = useOrderStatusPolling(
    result?.isPending && result.orderId ? result.orderId : null,
    authHeader,
    (resolved) => {
      setResult((current) =>
        current && current.orderId === resolved.id
          ? {
              success: resolved.status === "success" || resolved.status === "refunded",
              isPending: false,
              orderId: resolved.id,
              message:
                resolved.status === "success"
                  ? "Purchase confirmed - your data has been delivered."
                  : resolved.status === "refunded"
                    ? "This purchase could not be completed and your wallet has been refunded."
                    : (resolved.failureReason ?? "The purchase failed."),
            }
          : current,
      )
    },
  )

  // Set when the backend reports the price changed or the picked plan
  // just went unavailable - holds what the customer needs to see and
  // explicitly accept before anything is charged. Nothing is charged
  // while this is set; submitting again with confirmedPriceKobo set
  // sends expectedPriceKobo matching the new price/plan, which lets it
  // through on the next attempt.
  const [confirmState, setConfirmState] = useState<{
    kind: "price" | "network"
    message: string
    planCode: string
    priceKobo: number
    detectedNetwork?: string | null
  } | null>(null)

  // PERF FIX (audit finding: dead useCachedFetch hook + hottest
  // authenticated path uncached): plan loading previously hand-rolled a
  // fetch on every mount AND network change. Now it goes through the
  // purpose-built useAuthCachedFetch hook - cache-first render from
  // localStorage (per network key), background revalidation, TTL 60s
  // matching the API's private max-age, visibility-triggered refetch,
  // and abort-on-unmount. Network switches stay instant: a network the
  // user looked at 30 seconds ago renders from cache immediately.
  const plansUrl = `/api/pricing?serviceType=data&networkOrBiller=${encodeURIComponent(network)}&grouped=1`
  const {
    data: plansData,
    loading: plansLoading,
    error: plansError,
  } = useAuthCachedFetch<{ groups: PlanGroup[] }>(plansUrl, {
    storageKey: `pricing:data:${network.toLowerCase()}`,
    storageVersion: 2,
    ttlMs: 60_000,
    fallback: { groups: [] },
    transform: (raw) => ({ groups: (raw as { groups?: PlanGroup[] }).groups ?? [] }),
  })
  const groups = useMemo(() => plansData.groups, [plansData])

  // Auto-select the first sensible plan whenever the (possibly cached)
  // group list changes - same behavior as before, but driven by the
  // cached fetch result instead of inline fetch state.
  useEffect(() => {
    setGroupKey("")
    setPlanCode("")
    setCategory("")
    setConfirmState(null)
    if (groups.length) {
      // Land on whichever bucket actually has plans for this
      // network, preferring Daily when it does (matches habit -
      // daily plans are the most frequently bought) rather than
      // always defaulting to Daily and showing an empty tab.
      const firstNonEmpty =
        BUCKET_ORDER.find((b) =>
          groups.some((g) => bucketFor(validityDaysFromPlanCode(g.groupKey.split(":").pop() ?? g.groupKey)) === b),
        ) ?? "daily"
      setBucket(firstNonEmpty)
      const inFirstBucket = groups.filter(
        (g) => bucketFor(validityDaysFromPlanCode(g.groupKey.split(":").pop() ?? g.groupKey)) === firstNonEmpty,
      )
      const firstCat = inFirstBucket.length
        ? inFirstBucket[0].variants[0].category
        : groups[0].variants[0].category
      setCategory(firstCat)
      const firstInBucket =
        inFirstBucket.find((g) => g.variants.some((v) => v.category === firstCat)) ??
        inFirstBucket[0] ??
        groups[0]
      setGroupKey(firstInBucket.groupKey)
      setPlanCode(
        (firstInBucket.variants.find((v) => v.category === firstCat) ?? firstInBucket.variants[0]).planCode,
      )
    }
  }, [groups])

  // RETENTION FEATURE: apply a pending plan (draft resume or ?plan=
  // retry link) once the plan list for the restored network exists.
  // Defined after the auto-select effect so it runs later and wins.
  useEffect(() => {
    const wanted = pendingPlanRef.current
    if (!wanted || !groups.length) return
    const g = groups.find((x) => x.variants.some((v) => v.planCode === wanted))
    if (g) {
      const variant = g.variants.find((v) => v.planCode === wanted)!
      setGroupKey(g.groupKey)
      setPlanCode(wanted)
      setCategory(variant.category)
      setBucket(bucketOfGroupSafe(g))
    }
    pendingPlanRef.current = null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups])

  // RETENTION FEATURE (draft/resume): persist the non-sensitive form
  // (network, number, plan choice) as the user fills it. The PIN is
  // NEVER saved. Cleared automatically on a successful purchase.
  useEffect(() => {
    if (!phone.trim() && !planCode) return
    savePurchaseDraft({
      serviceType: "data",
      networkOrBiller: network,
      phone: phone.trim(),
      planCode: planCode || undefined,
      planLabel: planCode ? labelFromPlanCode(planCode) : undefined,
      category: category || undefined,
      bucket,
    })
  }, [network, phone, planCode, category, bucket])

  // groupKey is shaped "<network>:<base-plan-code>" (see
  // listPlanGroups/splitPlanCodeForGrouping in pricing.ts) - validity
  // lives in the part after the colon, so strip the network prefix
  // before parsing days out of it.
  function bucketOfGroup(g: PlanGroup): ValidityBucket {
    const codePart = g.groupKey.includes(":") ? g.groupKey.split(":").slice(1).join(":") : g.groupKey
    return bucketFor(validityDaysFromPlanCode(codePart))
  }
  const groupsInBucket = groups.filter((g) => bucketOfGroup(g) === bucket)

  // Every category present among this bucket's groups, in a stable
  // order (CATEGORY_LABELS order first, then anything unrecognized).
  const categoriesInBucket = Array.from(
    new Set(groupsInBucket.flatMap((g) => g.variants.map((v) => v.category))),
  ).sort((a, b) => {
    const order = Object.keys(CATEGORY_LABELS)
    const ai = order.indexOf(a), bi = order.indexOf(b)
    if (ai === -1 && bi === -1) return a.localeCompare(b)
    if (ai === -1) return 1
    if (bi === -1) return -1
    return ai - bi
  })

  // Groups within the current bucket that actually offer the selected
  // category - this is what populates the Plan dropdown once a Type
  // is chosen.
  const groupsForCategory = groupsInBucket.filter((g) => g.variants.some((v) => v.category === category))

  const selectedGroup = groups.find((g) => g.groupKey === groupKey)
  const selectedVariant = selectedGroup?.variants.find((v) => v.planCode === planCode)

  // BALANCE AWARENESS (audit finding): show the wallet balance next to
  // the price and warn BEFORE the PIN/review round-trip when the picked
  // plan costs more than the balance. 30s client-side cache via the
  // shared useWalletBalance hook; refreshed after a purchase resolves.
  const { balanceKobo, loading: balanceLoading, refresh: refreshBalance } = useWalletBalance()
  const priceKobo = selectedVariant?.priceKobo ?? null
  const balanceTooLow = balanceKobo > 0 && priceKobo != null && priceKobo > balanceKobo

  // RETENTION FEATURES — checkout promo code + gift message. The promo
  // is validated read-only here (the server re-validates at purchase
  // time); the gift note rides on the order when buying for someone
  // else's number. The promo resets automatically when the plan (and
  // therefore the amount) changes - PromoCodeField watches amountKobo.
  const [promoCode, setPromoCode] = useState("")
  const [promoValidated, setPromoValidated] = useState<ValidatedPromo | null>(null)
  const [isGift, setIsGift] = useState(false)
  const [giftMessage, setGiftMessage] = useState("")
  const [giftShareText_, setGiftShareText_] = useState<string | null>(null)

  const networkMismatch = phone.length > 0 && !matchesSelectedNetwork(phone, network)
  const detected = detectNetwork(phone)

  // Picks the cheapest variant of a group that matches the given
  // category (falls back to the group's cheapest variant overall if,
  // for some reason, that category isn't present on it).
  function selectGroup(g: PlanGroup, forCategory?: string) {
    setGroupKey(g.groupKey)
    const v = (forCategory ? g.variants.find((x) => x.category === forCategory) : undefined) ?? g.variants[0]
    setPlanCode(v.planCode)
    setConfirmState(null)
  }

  // Switching tabs re-picks category/groupKey/planCode from whatever's
  // now visible so the form never keeps a hidden-tab selection active
  // (which would let someone submit a plan they can no longer see).
  function selectBucket(b: ValidityBucket) {
    setBucket(b)
    const inBucket = groups.filter((g) => bucketOfGroup(g) === b)
    if (inBucket.length) {
      const cats = Array.from(new Set(inBucket.flatMap((g) => g.variants.map((v) => v.category))))
      const firstCat = cats.includes(category) ? category : cats[0]
      setCategory(firstCat)
      const firstGroup = inBucket.find((g) => g.variants.some((v) => v.category === firstCat)) ?? inBucket[0]
      selectGroup(firstGroup, firstCat)
    } else {
      setCategory(""); setGroupKey(""); setPlanCode(""); setConfirmState(null)
    }
  }

  // Changing Type: keep the bucket, switch to the first plan under the
  // newly chosen category.
  function selectCategory(c: string) {
    setCategory(c)
    const match = groupsInBucket.find((g) => g.variants.some((v) => v.category === c))
    if (match) selectGroup(match, c)
    else { setGroupKey(""); setPlanCode(""); setConfirmState(null) }
  }

  // Changing Plan: planCode is the variant's own code, which already
  // uniquely identifies its group too, so just look both up directly.
  function selectVariantByCode(code: string) {
    const g = groupsForCategory.find((x) => x.variants.some((v) => v.planCode === code))
    if (g) { setGroupKey(g.groupKey); setPlanCode(code); setConfirmState(null) }
  }

  async function submitPurchase(expectedPriceKobo: number | undefined, useplanCode: string, confirmNetworkMismatch: boolean) {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.access_token) throw new Error("Your session has expired. Sign in again to continue.")

    const res = await fetch("/api/vtu/data", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({
        network,
        phone,
        planCode: useplanCode,
        transactionPin: pin,
        expectedPriceKobo,
        confirmNetworkMismatch,
        // RETENTION FEATURES — promo code (sent only when validated;
        // the server re-validates) and gift message.
        promoCode: promoValidated ? promoValidated.code : undefined,
        giftMessage: isGift && giftMessage.trim() ? giftMessage.trim() : undefined,
      }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok && !data.requiresNetworkConfirmation && !data.requiresPriceConfirmation && !data.planUnavailable) {
      throw new Error(data.message ?? data.error ?? "Data purchase failed.")
    }
    return data
  }

  // Reads whatever confirmation gate the server just returned (price
  // change, plan unavailable, or network mismatch) and sets confirmState
  // accordingly. Returns true if a gate fired (caller should stop and
  // let the user act on it), false if the purchase actually went through
  // or failed for an unrelated reason.
  function handleGateResponse(data: any, fallbackPlanCode: string): boolean {
    if (data.requiresNetworkConfirmation) {
      setConfirmState({
        kind: "network",
        message: `This number looks like it's on ${data.detectedNetwork ?? "a different network"}, not ${network}. Data sent to the wrong network cannot be refunded.`,
        planCode: fallbackPlanCode,
        priceKobo: selectedVariant?.priceKobo ?? 0,
        detectedNetwork: data.detectedNetwork ?? null,
      })
      return true
    }
    if (data.requiresPriceConfirmation || data.planUnavailable) {
      setConfirmState({
        kind: "price",
        message: data.message,
        planCode: data.suggestedPlanCode ?? fallbackPlanCode,
        priceKobo: data.actualPriceKobo ?? data.suggestedPriceKobo,
      })
      return true
    }
    return false
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (loading || !planCode || !selectedVariant) return
    setResult(null)
    setConfirmState(null)
    setReviewOpen(true)
  }

  // Shared success handling for both submit paths: capture the gift
  // share text BEFORE the form clears, then reset promo/gift state.
  function onDataSuccess(chargedPriceKobo: number | null) {
    if (isGift && phone.trim() && phone.trim() !== user?.phone) {
      setGiftShareText_(
        giftShareText({
          serviceLabel: `${network} ${selectedVariant ? labelFromPlanCode(selectedVariant.planCode) : "data"}`,
          amountText: formatNaira(chargedPriceKobo ?? selectedVariant?.priceKobo ?? 0),
          senderName: user?.fullName,
          message: giftMessage,
        }),
      )
    } else {
      setGiftShareText_(null)
    }
    pushRecentPhone(phone.trim())
    recordQuickBuy({
      serviceType: "data",
      networkOrBiller: network,
      recipient: phone.trim(),
      amountKobo: chargedPriceKobo ?? selectedVariant?.priceKobo ?? undefined,
    })
    clearPurchaseDraft("data")
    setDraftBanner(null)
    setPhone("")
    setPin("")
    setIsGift(false)
    setGiftMessage("")
    setPromoValidated(null)
    setPromoCode("")
    void refreshBalance()
  }

  async function confirmPurchaseReview() {
    if (loading || !planCode) return
    setReviewOpen(false)
    setLoading(true)
    try {
      const data = await submitPurchase(selectedVariant?.priceKobo, planCode, false)
      if (handleGateResponse(data, planCode)) return
      setResult({
        success: Boolean(data.success),
        message: data.message ?? data.error ?? "The purchase could not be completed.",
        orderId: data.orderId,
        isPending: Boolean(data.isPending),
      })
      if (data.success) onDataSuccess(data.chargedAmountKobo ?? selectedVariant?.priceKobo ?? null)
    } catch (err) {
      handlePurchaseError(err, planCode)
    } finally {
      setLoading(false)
    }
  }

  // Shared failure handling for both submit paths: a connectivity
  // failure (request never reached the server, nothing charged) saves
  // the intent to the local retry queue; other errors surface as-is.
  function handlePurchaseError(err: unknown, failedPlanCode: string) {
    if (isNetworkFailure(err)) {
      queueFailedPurchase({
        serviceType: "data",
        networkOrBiller: network,
        recipient: phone.trim(),
        planLabel: failedPlanCode ? labelFromPlanCode(failedPlanCode) : undefined,
        amountKobo: selectedVariant?.priceKobo ?? undefined,
        href: `/dashboard/services/data?network=${encodeURIComponent(network)}&phone=${encodeURIComponent(phone.trim())}${failedPlanCode ? `&plan=${encodeURIComponent(failedPlanCode)}` : ""}`,
      })
      notifyPurchaseQueueChanged()
      setResult({ success: false, message: "Network problem. Your purchase details are saved below so you can retry when you're back online." })
    } else {
      setResult({ success: false, message: err instanceof Error ? err.message : "Data purchase failed. Please try again." })
    }
  }

  async function handleConfirm() {
    if (!confirmState || loading) return
    const pendingConfirmation = confirmState
    setLoading(true)
    setResult(null)
    try {
      const data = await submitPurchase(
        pendingConfirmation.priceKobo,
        pendingConfirmation.planCode,
        pendingConfirmation.kind === "network",
      )
      if (handleGateResponse(data, pendingConfirmation.planCode)) return
      setConfirmState(null)
      setResult({
        success: Boolean(data.success),
        message: data.message ?? data.error ?? "The purchase could not be completed.",
        orderId: data.orderId,
        isPending: Boolean(data.isPending),
      })
      if (data.success) onDataSuccess(data.chargedAmountKobo ?? pendingConfirmation.priceKobo)
    } catch (err) {
      handlePurchaseError(err, pendingConfirmation.planCode)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="container max-w-md py-8">
      <h1 className="mb-6 text-2xl font-heading font-bold text-secondary-text">Buy Data</h1>

      <PurchaseRetryBanner />

      <div className="mb-4 rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-100">
        <p>
          If a purchase fails, your money is refunded to your wallet instantly and you can try another plan. A purchase can fail when the number is not eligible for the plan, or when the plan is no longer available at that moment.
        </p>
      </div>

      {draftBanner && (
        <PurchaseDraftBanner
          draft={draftBanner}
          summary={[draftBanner.networkOrBiller, draftBanner.planLabel, draftBanner.phone].filter(Boolean).join(" · ")}
          onApply={() => {
            if (draftBanner.networkOrBiller && (NETWORKS as string[]).includes(draftBanner.networkOrBiller)) {
              setNetwork(draftBanner.networkOrBiller as NetworkName)
            }
            if (draftBanner.phone) setPhone(draftBanner.phone)
            if (draftBanner.bucket && BUCKET_ORDER.includes(draftBanner.bucket as ValidityBucket)) {
              setBucket(draftBanner.bucket as ValidityBucket)
            }
            if (draftBanner.planCode) pendingPlanRef.current = draftBanner.planCode
            setDraftBanner(null)
          }}
          onDiscard={() => {
            clearPurchaseDraft("data")
            setDraftBanner(null)
          }}
        />
      )}

      {result && (
        <ResultBanner
          className="mb-4"
          variant={result.isPending ? "warning" : result.success ? "success" : "error"}
          title={
            result.isPending
              ? statusPolling
                ? "Processing your purchase…"
                : "Almost there"
              : result.success
                ? "Success"
                : "Purchase failed"
          }
          message={
            result.isPending
              ? statusTimedOut
                ? "This is taking longer than usual. Your order is safe - we'll keep resolving it in the background and it will appear in your history. No need to stay on this page."
                : "Your order was accepted and is being delivered. This page updates automatically - you don't need to refresh."
              : result.message
          }
          onDismiss={() => setResult(null)}
        />
      )}
      {result?.success && giftShareText_ && (
        <div className="mb-4 rounded-2xl border border-pink-200 bg-pink-50 p-4 dark:border-pink-900/60 dark:bg-pink-950/40">
          <p className="text-sm font-medium text-pink-900 dark:text-pink-100">🎁 Gift sent!</p>
          <p className="mt-1 text-xs text-pink-800 dark:text-pink-200">Let them know with a one-tap notification (WhatsApp, SMS or any app you choose).</p>
          <GiftShareButton shareText={giftShareText_} />
        </div>
      )}
      {result?.success && (
        <DataBalanceCheck network={network} />
      )}
      {result?.isPending && polledOrder?.status === "pending" && (
        <p className="mb-4 flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
          <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary" aria-hidden="true" />
          Checking delivery status…
        </p>
      )}

      {confirmState && confirmState.kind === "network" && (
        <div className="mb-4 rounded-md border border-destructive bg-destructive/10 p-3 text-sm">
          <p className="mb-2 font-medium text-destructive">{confirmState.message}</p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleConfirm}
              disabled={loading}
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
            >
              {loading ? "Processing..." : `Confirm and buy for ${network} anyway`}
            </button>
            <button
              type="button"
              onClick={() => setConfirmState(null)}
              className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-secondary-text"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {confirmState && confirmState.kind === "price" && (
        <div className="mb-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <p className="mb-2">{confirmState.message}</p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleConfirm}
              disabled={loading}
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
            >
              {loading ? "Processing..." : `Confirm ${formatNaira(confirmState.priceKobo)}`}
            </button>
            <button
              type="button"
              onClick={() => setConfirmState(null)}
              className="rounded-md border border-amber-300 px-3 py-1.5 text-xs font-medium text-amber-900"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="mb-1 block text-sm font-medium text-secondary-text">Network</label>
          {/* Phase 10 redesign: brand logo tiles replace the text buttons.
              Same selection state, no behavior change. */}
          <NetworkPicker value={network} onChange={setNetwork} ariaLabel="Select a network" />
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label className="text-sm font-medium text-secondary-text">Phone number</label>
            {user?.phone && phone !== user.phone && (
              <button
                type="button"
                onClick={() => setPhone(user.phone!)}
                className="text-xs font-medium text-primary underline"
              >
                Use my number
              </button>
            )}
          </div>
          <input required type="tel" value={phone} onChange={(e) => setPhone(normalizeNgPhone(e.target.value))} placeholder="08012345678"
            className={`w-full rounded-md border px-3 py-2 text-sm ${networkMismatch ? "border-destructive" : "border-border"}`} />
          {user?.phone && phone === user.phone && (
            <p className="mt-1 text-xs text-muted-foreground">Buying for yourself. Edit the number above to buy for someone else.</p>
          )}
          {networkMismatch ? (
            <p className="mt-1 text-xs text-destructive">
              This looks like a {detected} number, but you selected {network}. Double-check before you pay.
            </p>
          ) : (
            phone.length >= 4 && (
              <p className="mt-1 text-xs text-muted-foreground">
                {detected ? `Detected network: ${detected}` : "Network not recognized from this prefix. You can still proceed"}
              </p>
            )
          )}
          {/* RETENTION FEATURE (gifting): attach a note when buying for someone else. */}
          <div className="mt-3">
            <GiftMessageField
              isGift={isGift}
              onIsGiftChange={setIsGift}
              message={giftMessage}
              onMessageChange={setGiftMessage}
              disabled={loading}
            />
          </div>
        </div>

        <div>
          <label htmlFor="data-plan-select" className="mb-1 block text-sm font-medium text-secondary-text">Data plan</label>

          {!plansLoading && !plansError && groups.length > 0 && (
            <div className="mb-2 grid grid-cols-4 gap-1.5">
              {BUCKET_ORDER.map((b) => (
                <button
                  type="button"
                  key={b}
                  onClick={() => selectBucket(b)}
                  className={`rounded-md border py-1.5 text-xs font-medium ${bucket === b ? "border-primary bg-primary/10 text-primary" : "border-border text-secondary-text"}`}
                >
                  {BUCKET_LABELS[b]}
                </button>
              ))}
            </div>
          )}

          {plansLoading ? (
            <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary-text/60">Loading plans…</div>
          ) : plansError ? (
            <div className="w-full rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{plansError}</div>
          ) : groups.length === 0 ? (
            <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary-text/60">
              No data plans are configured for {network} yet.
            </div>
          ) : groupsInBucket.length === 0 ? (
            <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary-text/60">
              No {BUCKET_LABELS[bucket].toLowerCase()} plans for {network} right now - try another tab.
            </div>
          ) : (
            <>
              {/* Type dropdown: every category present across the groups
                  in this bucket (cg/gifting/awoof/sme/direct/etc). Picking
                  a type filters which plans show in the Plan dropdown
                  below it, same two-step flow as Inlomax. */}
              <select
                value={category}
                onChange={(e) => selectCategory(e.target.value)}
                aria-label="Data type"
                className="mb-2 w-full rounded-md border border-border px-3 py-2 text-sm"
              >
                {categoriesInBucket.map((c) => (
                  <option key={c} value={c}>{categoryLabel(c)}</option>
                ))}
              </select>

              {groupsForCategory.length === 0 ? (
                <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary-text/60">
                  No {categoryLabel(category).toLowerCase()} plans for {network} in this tab.
                </div>
              ) : (
                // Phase 10 redesign: plan cards grid (big bold size, validity
                // chip, price, computed "Best value" tag) replaces the plan
                // dropdown. Same plan codes, same selection state.
                <div role="radiogroup" aria-label="Data plan" className="grid grid-cols-2 gap-2 p-0.5">
                  {groupsForCategory.map((g) => {
                    const v = g.variants.find((x) => x.category === category)!
                    return (
                      <PlanCard
                        key={v.planCode}
                        plan={{
                          planCode: v.planCode,
                          label: labelFromPlanCode(v.planCode),
                          priceKobo: v.priceKobo,
                          sizeMb: sizeMbFromPlanCode(v.planCode),
                          validity: validityChipFromPlanCode(v.planCode),
                          category: null,
                        }}
                        selected={planCode === v.planCode}
                        isBestValue={bestValueCodeAmong(
                          groupsForCategory.map((x) => {
                            const variant = x.variants.find((y) => y.category === category)!
                            return {
                              planCode: variant.planCode,
                              label: labelFromPlanCode(variant.planCode),
                              priceKobo: variant.priceKobo,
                              sizeMb: sizeMbFromPlanCode(variant.planCode),
                            }
                          }),
                        ) === v.planCode}
                        onSelect={selectVariantByCode}
                      />
                    )
                  })}
                </div>
              )}
            </>
          )}

          {selectedVariant && (
            <p className="mt-1 text-sm font-medium text-secondary-text">
              You&apos;ll pay {formatNaira(selectedVariant.priceKobo)}
              {!balanceLoading && (
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  · Balance {formatNaira(balanceKobo)}
                </span>
              )}
            </p>
          )}
          {balanceTooLow && (
            <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-100">
              <p>
                Your balance ({formatNaira(balanceKobo)}) isn&apos;t enough for this plan (
                {formatNaira(priceKobo!)}). You&apos;re short {formatNaira(priceKobo! - balanceKobo)}.
              </p>
              <Link
                href="/wallet"
                className="mt-1 inline-block font-semibold text-primary underline underline-offset-2"
              >
                Fund your wallet
              </Link>
            </div>
          )}
        </div>

        {user && !user.hasTransactionPin ? (
          <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            You need to set a transaction PIN before you can buy data.{" "}
            <Link href="/settings" className="font-medium underline">
              Set your PIN in Settings
            </Link>
          </div>
        ) : (
          <>
            {/* RETENTION FEATURE: admin promo/coupon codes. The saving is
                validated and re-validated server-side; nothing here is
                trusted for money math. */}
            <PromoCodeField
              serviceType="data"
              amountKobo={priceKobo}
              code={promoCode}
              onCodeChange={setPromoCode}
              onValidated={setPromoValidated}
              disabled={loading}
            />
            <div>
              <label className="mb-2 block text-sm font-medium text-secondary-text dark:text-foreground">Transaction PIN</label>
              <PinKeypad value={pin} onChange={setPin} disabled={loading} />
            </div>
          </>
        )}

        <button type="submit" disabled={loading || !!confirmState || !planCode || !user?.hasTransactionPin}
          className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
          {loading ? "Processing..." : "Buy data"}
        </button>
      </form>
      <PurchaseReviewDialog
        open={reviewOpen}
        title="Review data purchase"
        description="Check the selected plan, network, and recipient before continuing. Current provider pricing is checked when you confirm."
        rows={[
          { label: "Network", value: network },
          { label: "Phone number", value: phone.trim() },
          { label: "Data plan", value: planCode ? labelFromPlanCode(planCode) : "No plan selected" },
          { label: "Plan type", value: category ? categoryLabel(category) : "Standard" },
          { label: "Displayed price", value: selectedVariant ? formatNaira(selectedVariant.priceKobo) : "Price unavailable" },
          // RETENTION FEATURES: promo + gift rows appear only when set.
          ...(promoValidated
            ? [{ label: `Promo ${promoValidated.code}`, value: `${promoValidated.discountLabel}, you save ${formatNaira(promoValidated.discountKobo)}` }]
            : []),
          ...(isGift && giftMessage.trim() ? [{ label: "Gift message", value: giftMessage.trim() }] : []),
        ]}
        confirmLabel="Check price and continue"
        loading={loading}
        onConfirm={confirmPurchaseReview}
        onCancel={() => setReviewOpen(false)}
      />
    </div>
  )
}
