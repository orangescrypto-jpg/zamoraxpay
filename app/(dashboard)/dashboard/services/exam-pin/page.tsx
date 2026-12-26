// app/(dashboard)/dashboard/services/exam-pin/page.tsx
"use client"

import { useEffect, useMemo, useState } from "react"
import { useAuthCachedFetch } from "@/hooks/useCachedFetch"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { ResultBanner } from "@/components/ui/result-banner"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { BillerPicker } from "@/components/dashboard/BillerPicker"
import { PromoCodeField, type ValidatedPromo } from "@/components/dashboard/PromoCodeField"

const EXAM_BODIES = ["WAEC", "NECO", "JAMB", "NABTEB"]

// JAMB sells FIVE distinct real products where other boards sell two -
// a bare registration PIN, the same bundled with a mock exam, a
// registration PIN explicitly without a mock exam (a separate, separately
// priced product from the bare one - not the same as leaving mock out
// of the plain PIN), a mock-exam-only product with no registration, and
// result checking. Those extra three ("registration_with_mock",
// "registration_without_mock", "mock_only") are JAMB-only; every other
// board only ever offers "registration" / "result_checker" (see
// classifyExamPinType in providerPlanSync.ts for how these are derived
// from each provider's catalog).
type PinType =
  | "registration"
  | "registration_with_mock"
  | "registration_without_mock"
  | "mock_only"
  | "result_checker"

const PIN_TYPE_LABELS: Record<PinType, string> = {
  registration: "Registration PIN",
  registration_with_mock: "Registration PIN (with mock)",
  registration_without_mock: "Registration PIN (without mock)",
  mock_only: "Mock Exam Only",
  result_checker: "Result Checker PIN",
}

const PIN_TYPE_DESCRIPTIONS: Record<PinType, string> = {
  registration: "Used to register for the exam, before it's written.",
  registration_with_mock: "Registers you for the exam and includes a mock exam.",
  registration_without_mock: "Registers you for the exam only, with no mock exam included.",
  mock_only: "A mock exam only - does not register you for the real exam.",
  result_checker: "Used to check your result, after it's released.",
}

// Shown as PIN-type options for the currently selected exam body. JAMB
// gets its extra mock-related options; every other board keeps the
// original two.
function pinTypesFor(examBody: string): PinType[] {
  return examBody === "JAMB"
    ? ["registration", "registration_with_mock", "registration_without_mock", "mock_only", "result_checker"]
    : ["registration", "result_checker"]
}

interface Plan {
  planCode: string
  priceKobo: number
}

interface DeliveredPin {
  pin: string
  serialNumber?: string
}

interface DeliveredData {
  pins?: DeliveredPin[]
  deliveryNote?: string
}

export default function ExamPinPage() {
  const [examBody, setExamBody] = useState(EXAM_BODIES[0])
  const [pinType, setPinType] = useState<PinType>("result_checker")
  const [quantity, setQuantity] = useState("1")
  const [pin, setPin] = useState("")
  const [loading, setLoading] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)
  const [deliveredData, setDeliveredData] = useState<DeliveredData | null>(null)
  // RETENTION FEATURE: checkout promo code (validated read-only here;
  // the server re-validates inside purchaseFlow).
  const [promoCode, setPromoCode] = useState("")
  const [promoValidated, setPromoValidated] = useState<ValidatedPromo | null>(null)
  // PERF FIX: plan/price loading goes through useAuthCachedFetch now
  // (cache-first from localStorage, TTL 60s matching the API's private
  // max-age) instead of a fresh fetch on every mount/exam-body change.
  const plansUrl = `/api/pricing?serviceType=exam_pin&networkOrBiller=${encodeURIComponent(examBody)}`
  const {
    data: plansData,
    loading: plansLoading,
    error: plansError,
  } = useAuthCachedFetch<{ plans: Plan[] }>(plansUrl, {
    storageKey: `pricing:exam_pin:${examBody}`,
    storageVersion: 2,
    ttlMs: 60_000,
    fallback: { plans: [] },
    transform: (raw) => ({ plans: (raw as { plans?: Plan[] }).plans ?? [] }),
  })
  const plans = useMemo(() => plansData.plans, [plansData])


  const availablePinTypes = useMemo(() => pinTypesFor(examBody), [examBody])

  // Switching exam body can make the currently-selected pin type
  // invalid (e.g. leaving JAMB while "mock_only" is selected) - fall
  // back to "registration" rather than silently submitting a pinType
  // the new board doesn't support.
  useEffect(() => {
    if (!availablePinTypes.includes(pinType)) setPinType("registration")
  }, [availablePinTypes, pinType])

  const selectedPlan = plans.find((p) => p.planCode === pinType)
  const unitPriceKobo = selectedPlan?.priceKobo ?? null
  const parsedQuantity = Math.max(1, parseInt(quantity, 10) || 1)
  const totalPriceKobo = unitPriceKobo != null ? unitPriceKobo * parsedQuantity : null
  const priceError = plansError ?? (!plansLoading && !selectedPlan ? `No ${PIN_TYPE_LABELS[pinType]} price configured for ${examBody} yet.` : null)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (loading) return
    setReviewOpen(true)
  }

  async function confirmPurchaseReview() {
    if (loading) return
    setReviewOpen(false)
    setResult(null)
    setDeliveredData(null)
    setLoading(true)
    try {
      const supabase = createClient()
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.access_token) throw new Error("Your session has expired. Sign in again to continue.")

      const res = await fetch("/api/vtu/exam-pin", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ examBody, pinType, quantity: parsedQuantity, transactionPin: pin, promoCode: promoValidated ? promoValidated.code : undefined }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.message ?? data.error ?? "Exam PIN purchase failed.")
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "The purchase could not be completed." })
      if (data.success) {
        setPin("")
        setPromoValidated(null)
        setPromoCode("")
        if (data.deliveredData) setDeliveredData(data.deliveredData)
      }
    } catch (err) {
      setResult({ success: false, message: err instanceof Error ? err.message : "Exam PIN purchase failed. Please try again." })
    } finally {
      setLoading(false)
    }
  }
  return (
    <div className="container max-w-md py-8">
      <h1 className="mb-6 text-2xl font-heading font-bold text-secondary-text">Buy Exam PIN</h1>

      {result && (
        <ResultBanner
          className="mb-4"
          variant={result.success ? "success" : "error"}
          title={result.success ? "Success" : "Purchase failed"}
          message={result.message}
          onDismiss={() => setResult(null)}
        />
      )}

      {/* This is the actual thing the customer paid for - it must stay
          visible and copyable, not just flash in a toast. It's also
          saved with the order (delivered_data column), so it's still
          retrievable from history afterward if they navigate away. */}
      {deliveredData?.pins && deliveredData.pins.length > 0 && (
        <div className="mb-4 space-y-2 rounded-md border border-accent/30 bg-accent/5 p-4">
          <p className="text-sm font-semibold text-secondary-text">Your PIN{deliveredData.pins.length > 1 ? "s" : ""}</p>
          {deliveredData.pins.map((p, i) => (
            <div key={i} className="rounded-md bg-white p-3 font-mono text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="tracking-widest">{p.pin}</span>
                <button
                  type="button"
                  onClick={() => { void navigator.clipboard?.writeText(p.pin).catch(() => setResult({ success: false, message: "Could not copy automatically. Please select and copy the PIN." })) }}
                  className="shrink-0 rounded border border-border px-2 py-1 text-xs font-sans text-secondary-text hover:bg-muted"
                >
                  Copy
                </button>
              </div>
              {p.serialNumber && (
                <p className="mt-1 text-xs font-sans text-secondary-text/70">Serial: {p.serialNumber}</p>
              )}
            </div>
          ))}
          <p className="text-xs text-secondary-text/70">
            Save this now. You can also find it later in your order history.
          </p>
        </div>
      )}

      {deliveredData?.deliveryNote && (
        <div className="mb-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          {deliveredData.deliveryNote}
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="mb-1 block text-sm font-medium text-secondary-text">Exam body</label>
          {/* Phase 10 redesign: board logo tiles replace the text grid. */}
          <BillerPicker
            options={EXAM_BODIES.map((b) => ({ value: b, label: b }))}
            value={examBody}
            onChange={setExamBody}
            logoKind="exam"
            columns={4}
            ariaLabel="Exam body"
          />
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary-text">PIN type</label>
          <div className="grid grid-cols-2 gap-2">
            {availablePinTypes.map((t) => (
              <button type="button" key={t} onClick={() => setPinType(t)}
                className={`rounded-md border py-2 text-sm font-medium ${pinType === t ? "border-primary bg-primary/10 text-primary" : "border-border text-secondary-text"}`}>
                {PIN_TYPE_LABELS[t]}
              </button>
            ))}
          </div>
          <p className="mt-1 text-xs text-secondary-text/70">
            {PIN_TYPE_DESCRIPTIONS[pinType]}
          </p>
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary-text">Quantity</label>
          <input required type="number" min={1} max={10} value={quantity} onChange={(e) => setQuantity(e.target.value)}
            className="w-full rounded-md border border-border px-3 py-2 text-sm" />
        </div>

        <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
          {plansLoading ? (
            <span className="text-secondary-text/60">Loading price…</span>
          ) : priceError ? (
            <span className="text-destructive">{priceError}</span>
          ) : totalPriceKobo != null ? (
            <div className="flex items-center justify-between">
              <span className="text-secondary-text/70">
                {formatNaira(unitPriceKobo!)} × {parsedQuantity}
              </span>
              <span className="font-semibold text-secondary-text">You'll pay {formatNaira(totalPriceKobo)}</span>
            </div>
          ) : null}
        </div>

        {/* RETENTION FEATURE: admin promo/coupon codes. */}
        <PromoCodeField
          serviceType="exam_pin"
          amountKobo={totalPriceKobo}
          code={promoCode}
          onCodeChange={setPromoCode}
          onValidated={setPromoValidated}
          disabled={loading}
        />

        <div>
          <label className="mb-2 block text-sm font-medium text-secondary-text dark:text-foreground">Transaction PIN</label>
          <PinKeypad value={pin} onChange={setPin} disabled={loading} />
        </div>

        <button type="submit" disabled={loading || plansLoading || unitPriceKobo == null}
          className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
          {loading ? "Processing..." : "Buy PIN"}
        </button>
      </form>
      <PurchaseReviewDialog
        open={reviewOpen}
        title="Review exam PIN purchase"
        description="Check the examination body, PIN type, quantity, and estimated total before continuing."
        rows={[
          { label: "Examination body", value: examBody },
          { label: "PIN type", value: PIN_TYPE_LABELS[pinType] ?? pinType },
          { label: "Quantity", value: String(parsedQuantity) },
          { label: "Unit price", value: unitPriceKobo != null ? formatNaira(unitPriceKobo) : "Price unavailable" },
          { label: "Estimated total", value: totalPriceKobo != null ? formatNaira(totalPriceKobo) : "Price unavailable" },
          // RETENTION FEATURE: promo row appears only when validated.
          ...(promoValidated
            ? [{ label: `Promo ${promoValidated.code}`, value: `${promoValidated.discountLabel}, you save ${formatNaira(promoValidated.discountKobo)}` }]
            : []),
        ]}
        confirmLabel="Confirm purchase"
        loading={loading}
        onConfirm={confirmPurchaseReview}
        onCancel={() => setReviewOpen(false)}
      />
    </div>
  )
}
