// app/(dashboard)/dashboard/services/cable/page.tsx
// Phase 10 redesign: provider logo tiles (BillerPicker), package cards with
// a "Best value" tag, and a provider-backed verified-name banner (mySubwallet
// smartcard validation via our authenticated /api/verify/smartcard route)
// shown before the PIN step. Every previous behavior is kept: cached plan
// fetch, price-confirmation gate, plan-unavailable gate, review dialog.
"use client"

import { useEffect, useMemo, useState } from "react"
import { useAuthCachedFetch } from "@/hooks/useCachedFetch"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { ResultBanner } from "@/components/ui/result-banner"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { BillerPicker } from "@/components/dashboard/BillerPicker"
import { PlanCard, bestValueCodeAmong } from "@/components/dashboard/PlanCard"
import { PromoCodeField, type ValidatedPromo } from "@/components/dashboard/PromoCodeField"
import { BadgeCheck, ShieldAlert } from "lucide-react"

const BILLERS = ["DSTV", "GOtv", "StarTimes", "Showmax"]

interface PlanVariant {
  planCode: string
  category: string
  priceKobo: number
}

interface PlanGroup {
  groupKey: string
  cheapestPriceKobo: number
  variants: PlanVariant[]
}

interface SmartcardVerification {
  available: boolean
  verified?: boolean
  name?: string
  message?: string
}

// Plan codes are the canonical keys produced by canonicalPlanKey()
// (see src/services/planNormalization.ts): a recognized tier
// ("compact-plus", "super-antenna") or a recognized add-on
// ("addon-french-11", "addon-movie-bundle"), each with an optional
// trailing "-<N>d" validity suffix. Formats those into a readable
// label. A plan_code that matches neither shape is a genuine
// low-confidence row (an unrecognized provider-internal code like
// "dstv79", or a stale pre-normalization row pending the plan-code
// migration) - title-cased instead of shown as a raw slug, same
// fallback principle as the data page's labelFromPlanCode.
function titleCaseFallback(code: string): string {
  return code
    .split("-")
    .filter(Boolean)
    .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1))
    .join(" ")
}

function labelFromPlanCode(code: string, biller: string): string {
  const match = code.match(/^(addon-)?([a-z0-9]+(?:-[a-z0-9]+)*?)(?:-(\d+)d)?$/i)
  if (!match) return `${biller} ${titleCaseFallback(code)}`
  const [, addonPrefix, base, daysStr] = match
  const words = base.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1))
  const validitySuffix = daysStr ? ` (${daysStr} days)` : ""
  return addonPrefix
    ? `${biller} ${words.join(" ")} Add-on${validitySuffix}`
    : `${biller} ${words.join(" ")}${validitySuffix}`
}

export default function CablePage() {
  const [biller, setBiller] = useState(BILLERS[0])
  const [smartcardNumber, setSmartcardNumber] = useState("")
  // Cable plan_codes have no category variants (see pricing.ts
  // listPlanGroups - cable's canonical code has no category suffix),
  // so every group here has exactly one variant. Grouped API is still
  // used so cable gets the same price-confirmation and plan-
  // unavailable safety net as data, without needing separate logic.
  // PERF FIX: package loading now goes through useAuthCachedFetch
  // (cache-first from localStorage, 60s TTL matching the API's private
  // max-age) instead of a fresh fetch on every mount/biller change.
  const plansUrl = `/api/pricing?serviceType=cable&networkOrBiller=${encodeURIComponent(biller)}&grouped=1`
  const {
    data: plansData,
    loading: plansLoading,
    error: plansError,
  } = useAuthCachedFetch<{ groups: PlanGroup[] }>(plansUrl, {
    storageKey: `pricing:cable:${biller.toLowerCase()}`,
    storageVersion: 2,
    ttlMs: 60_000,
    fallback: { groups: [] },
    transform: (raw) => ({ groups: (raw as { groups?: PlanGroup[] }).groups ?? [] }),
  })
  const groups = useMemo(() => plansData.groups, [plansData])
  const [planCode, setPlanCode] = useState("")
  const [pin, setPin] = useState("")
  const [loading, setLoading] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)
  const [confirmState, setConfirmState] = useState<{
    message: string
    planCode: string
    priceKobo: number
  } | null>(null)

  // RETENTION FEATURE — checkout promo code (validated read-only here;
  // the server re-validates at purchase time inside purchaseFlow).
  const [promoCode, setPromoCode] = useState("")
  const [promoValidated, setPromoValidated] = useState<ValidatedPromo | null>(null)

  // Provider-backed verification (Phase 5): mySubwallet's smartcard
  // validation through OUR authenticated route. Debounced so typing does
  // not fire a request per keystroke. Optional - a verification failure is
  // a loud warning, never a hard block (other providers stay usable).
  const [verification, setVerification] = useState<SmartcardVerification | null>(null)
  const [verifying, setVerifying] = useState(false)

  useEffect(() => {
    const digits = smartcardNumber.replace(/\D/g, "")
    setVerification(null)
    if (digits.length < 8) return
    const handle = setTimeout(async () => {
      setVerifying(true)
      try {
        const supabase = createClient()
        const { data: { session } } = await supabase.auth.getSession()
        const res = await fetch("/api/verify/smartcard", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token ?? ""}` },
          body: JSON.stringify({ biller, smartcardNumber: digits }),
        })
        if (res.ok) setVerification(await res.json())
        else setVerification(null)
      } catch {
        setVerification(null)
      } finally {
        setVerifying(false)
      }
    }, 600)
    return () => clearTimeout(handle)
  }, [smartcardNumber, biller])

  // Auto-select the first package when the (possibly cached) group
  // list changes — same behavior the old loader had inline.
  useEffect(() => {
    setPlanCode("")
    setConfirmState(null)
    if (groups.length) setPlanCode(groups[0].variants[0].planCode)
  }, [groups])

  const allVariants = groups.flatMap((g) => g.variants)
  const selectedPlan = allVariants.find((p) => p.planCode === planCode)
  const bestValueCode = bestValueCodeAmong(
    allVariants.map((p) => ({ planCode: p.planCode, label: labelFromPlanCode(p.planCode, biller), priceKobo: p.priceKobo })),
  )

  async function submitPurchase(expectedPriceKobo: number | undefined, useplanCode: string) {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.access_token) throw new Error("Your session has expired. Sign in again to continue.")

    const res = await fetch("/api/vtu/cable", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({
        biller,
        smartcardNumber,
        planCode: useplanCode,
        transactionPin: pin,
        expectedPriceKobo,
        // RETENTION FEATURE — promo code (sent only when validated).
        promoCode: promoValidated ? promoValidated.code : undefined,
      }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok && !data.requiresPriceConfirmation && !data.planUnavailable) throw new Error(data.message ?? data.error ?? "Cable TV payment failed.")
    return data
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (loading || !planCode || !selectedPlan) return
    setResult(null)
    setConfirmState(null)
    setReviewOpen(true)
  }

  async function confirmPurchaseReview() {
    if (loading || !planCode) return
    setReviewOpen(false)
    setLoading(true)
    try {
      const data = await submitPurchase(selectedPlan?.priceKobo, planCode)
      if (data.requiresPriceConfirmation || data.planUnavailable) {
        setConfirmState({
          message: data.message ?? "The selected package needs confirmation.",
          planCode: data.suggestedPlanCode ?? planCode,
          priceKobo: data.actualPriceKobo ?? data.suggestedPriceKobo,
        })
        return
      }
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "The purchase could not be completed." })
      if (data.success) { setSmartcardNumber(""); setPin(""); setVerification(null); setPromoValidated(null); setPromoCode("") }
    } catch (err) {
      setResult({ success: false, message: err instanceof Error ? err.message : "Cable TV payment failed. Please try again." })
    } finally {
      setLoading(false)
    }
  }

  async function handleConfirm() {
    if (!confirmState || loading) return
    const pendingConfirmation = confirmState
    setLoading(true)
    setResult(null)
    try {
      const data = await submitPurchase(pendingConfirmation.priceKobo, pendingConfirmation.planCode)
      setConfirmState(null)
      if (data.requiresPriceConfirmation || data.planUnavailable) {
        setConfirmState({
          message: data.message ?? "The selected package needs confirmation.",
          planCode: data.suggestedPlanCode ?? pendingConfirmation.planCode,
          priceKobo: data.actualPriceKobo ?? data.suggestedPriceKobo,
        })
        return
      }
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "The purchase could not be completed." })
      if (data.success) { setSmartcardNumber(""); setPin(""); setVerification(null); setPromoValidated(null); setPromoCode("") }
    } catch (err) {
      setResult({ success: false, message: err instanceof Error ? err.message : "Cable TV payment failed. Please try again." })
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="container max-w-md py-8">
      <h1 className="mb-6 text-2xl font-heading font-bold text-secondary">Pay Cable TV</h1>

      <div className="mb-4 rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-100">
        <p className="font-medium">Before you buy</p>
        <p className="mt-1">
          If a purchase fails, it usually means the plan is not currently available, or that your smartcard
          or IUC number is not eligible for it. Please try another plan, or check back later.
        </p>
      </div>

      {result && (
        <ResultBanner
          className="mb-4"
          variant={result.success ? "success" : "error"}
          title={result.success ? "Success" : "Purchase failed"}
          message={result.message}
          onDismiss={() => setResult(null)}
        />
      )}

      {confirmState && (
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
          <label className="mb-1 block text-sm font-medium text-secondary">Provider</label>
          <BillerPicker
            options={BILLERS.map((b) => ({ value: b, label: b }))}
            value={biller}
            onChange={setBiller}
            logoKind="cable"
            columns={4}
            ariaLabel="Cable TV provider"
          />
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary">Smartcard / IUC number</label>
          <input required value={smartcardNumber} onChange={(e) => setSmartcardNumber(e.target.value)} inputMode="numeric"
            className="w-full rounded-md border border-border px-3 py-2 text-sm" />
          {verifying && (
            <p className="mt-1 text-xs text-muted-foreground">Checking this smartcard number...</p>
          )}
          {verification?.available && verification.verified && verification.name && (
            <div className="mt-2 flex items-center gap-2 rounded-md border border-emerald-300 bg-emerald-50 p-2.5 text-sm text-emerald-900 dark:border-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-100">
              <BadgeCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                Verified: <span className="font-semibold">{verification.name}</span> on {biller}
              </span>
            </div>
          )}
          {verification?.available && verification.verified === false && verification.message && (
            <div className="mt-2 flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100">
              <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{verification.message} Double-check the number before you pay.</span>
            </div>
          )}
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary">Package</label>
          {plansLoading ? (
            <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary/60">Loading packages...</div>
          ) : plansError ? (
            <div className="w-full rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{plansError}</div>
          ) : allVariants.length === 0 ? (
            <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary/60">
              No packages are configured for {biller} yet.
            </div>
          ) : (
            // Phase 10 redesign: package cards grid (bold price, validity
            // chip, "Best value" per cheapest ratio) replaces the select.
            <div role="radiogroup" aria-label="Cable package" className="grid max-h-72 grid-cols-2 gap-2 overflow-y-auto p-0.5">
              {allVariants.map((p) => (
                <PlanCard
                  key={p.planCode}
                  plan={{
                    planCode: p.planCode,
                    label: labelFromPlanCode(p.planCode, biller),
                    priceKobo: p.priceKobo,
                    validity: null,
                    category: p.category !== "standard" ? p.category : null,
                  }}
                  selected={planCode === p.planCode}
                  isBestValue={bestValueCode === p.planCode}
                  onSelect={(code) => { setPlanCode(code); setConfirmState(null) }}
                />
              ))}
            </div>
          )}
          {selectedPlan && (
            <p className="mt-1 text-sm font-medium text-secondary">
              You&apos;ll pay {formatNaira(selectedPlan.priceKobo)}
            </p>
          )}
        </div>

        {/* RETENTION FEATURE: admin promo/coupon codes. */}
        <PromoCodeField
          serviceType="cable"
          amountKobo={selectedPlan?.priceKobo ?? null}
          code={promoCode}
          onCodeChange={setPromoCode}
          onValidated={setPromoValidated}
          disabled={loading}
        />

        <div>
          <label className="mb-2 block text-sm font-medium text-secondary dark:text-foreground">Transaction PIN</label>
          <PinKeypad value={pin} onChange={setPin} disabled={loading} />
        </div>

        <button type="submit" disabled={loading || !planCode}
          className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
          {loading ? "Processing..." : "Pay subscription"}
        </button>
      </form>
      <PurchaseReviewDialog
        open={reviewOpen}
        title="Review cable TV payment"
        description="Check the provider, smartcard number, and selected package before continuing. Provider pricing is checked when you confirm."
        rows={[
          { label: "Provider", value: biller },
          { label: "Smartcard number", value: smartcardNumber.trim() },
          { label: "Customer", value: verification?.available && verification.verified && verification.name ? verification.name : "Not verified" },
          { label: "Package", value: planCode.replaceAll("_", " ") },
          { label: "Displayed price", value: selectedPlan ? formatNaira(selectedPlan.priceKobo) : "Price unavailable" },
          // RETENTION FEATURE: promo row appears only when validated.
          ...(promoValidated
            ? [{ label: `Promo ${promoValidated.code}`, value: `${promoValidated.discountLabel} — you save ${formatNaira(promoValidated.discountKobo)}` }]
            : []),
        ]}
        confirmLabel="Check price and continue"
        loading={loading}
        onConfirm={confirmPurchaseReview}
        onCancel={() => setReviewOpen(false)}
      />
    </div>
  )
}
