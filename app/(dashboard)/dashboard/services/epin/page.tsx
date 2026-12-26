// app/(dashboard)/dashboard/services/epin/page.tsx
"use client"

import { useEffect, useMemo, useState } from "react"
import { useAuthCachedFetch } from "@/hooks/useCachedFetch"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { ResultBanner } from "@/components/ui/result-banner"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { NetworkPicker } from "@/components/dashboard/NetworkPicker"
import { PromoCodeField, type ValidatedPromo } from "@/components/dashboard/PromoCodeField"

const NETWORKS = ["MTN", "Airtel", "Glo", "9mobile"]

// VTU.ng-enforced denominations (see src/services/providers/vtu/vtung.ts's
// VALID_EPIN_VALUES). Kept as string plan codes, same as exam-pin's
// pinType, since plan_code in pricing/provider_plan_mappings is a string.
const DENOMINATIONS = ["100", "200", "500"]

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

export default function EpinPage() {
  const [network, setNetwork] = useState(NETWORKS[0])
  const [denomination, setDenomination] = useState(DENOMINATIONS[0])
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
  // PERF FIX: price loading now goes through useAuthCachedFetch
  // (cache-first from localStorage, 60s TTL matching the API's private
  // max-age) instead of a fresh fetch on every mount/network change.
  const plansUrl = `/api/pricing?serviceType=epin&networkOrBiller=${encodeURIComponent(network)}`
  const {
    data: plansData,
    loading: plansLoading,
    error: plansError,
  } = useAuthCachedFetch<{ plans: Plan[] }>(plansUrl, {
    storageKey: `pricing:epin:${String(network).toLowerCase()}`,
    storageVersion: 2,
    ttlMs: 60_000,
    fallback: { plans: [] },
    transform: (raw) => ({ plans: (raw as { plans?: Plan[] }).plans ?? [] }),
  })
  const plans = useMemo(() => plansData.plans, [plansData])


  const selectedPlan = plans.find((p) => p.planCode === denomination)
  const unitPriceKobo = selectedPlan?.priceKobo ?? null
  const parsedQuantity = Math.max(1, Math.min(40, parseInt(quantity, 10) || 1))
  const totalPriceKobo = unitPriceKobo != null ? unitPriceKobo * parsedQuantity : null
  const priceError = plansError ?? (!plansLoading && !selectedPlan ? `No ₦${denomination} ePIN price configured for ${network} yet.` : null)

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

      const res = await fetch("/api/vtu/epin", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ network, denomination, quantity: parsedQuantity, transactionPin: pin, promoCode: promoValidated ? promoValidated.code : undefined }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.message ?? data.error ?? "ePIN purchase failed.")
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "The purchase could not be completed." })
      if (data.success) {
        setPin("")
        setPromoValidated(null)
        setPromoCode("")
        if (data.deliveredData) setDeliveredData(data.deliveredData)
      }
    } catch (error) {
      setResult({ success: false, message: error instanceof Error ? error.message : "ePIN purchase failed. Please try again." })
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="container max-w-md py-8">
      <h1 className="mb-6 text-2xl font-heading font-bold text-secondary">Buy ePIN</h1>

      {result && (
        <ResultBanner
          className="mb-4"
          variant={result.success ? "success" : "error"}
          title={result.success ? "Success" : "Purchase failed"}
          message={result.message}
          onDismiss={() => setResult(null)}
        />
      )}

      {/* This is the actual thing the customer paid for — it must stay
          visible and copyable, not just flash in a toast. It's also
          saved with the order (delivered_data column), so it's still
          retrievable from history afterward if they navigate away. */}
      {deliveredData?.pins && deliveredData.pins.length > 0 && (
        <div className="mb-4 space-y-2 rounded-md border border-accent/30 bg-accent/5 p-4">
          <p className="text-sm font-semibold text-secondary">Your PIN{deliveredData.pins.length > 1 ? "s" : ""}</p>
          {deliveredData.pins.map((p, i) => (
            <div key={i} className="rounded-md bg-white p-3 font-mono text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="tracking-widest">{p.pin}</span>
                <button
                  type="button"
                  onClick={() => navigator.clipboard?.writeText(p.pin)}
                  className="shrink-0 rounded border border-border px-2 py-1 text-xs font-sans text-secondary hover:bg-muted"
                >
                  Copy
                </button>
              </div>
              {p.serialNumber && (
                <p className="mt-1 text-xs font-sans text-secondary/70">Serial: {p.serialNumber}</p>
              )}
            </div>
          ))}
          <p className="text-xs text-secondary/70">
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
          <label className="mb-1 block text-sm font-medium text-secondary">Network</label>
          {/* Phase 10 redesign: brand logo tiles replace the text buttons. */}
          <NetworkPicker value={network} onChange={setNetwork} ariaLabel="Select a network" />
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary">Denomination</label>
          <div className="grid grid-cols-3 gap-2">
            {DENOMINATIONS.map((d) => (
              <button type="button" key={d} onClick={() => setDenomination(d)}
                className={`rounded-md border py-2 text-sm font-medium ${denomination === d ? "border-primary bg-primary/10 text-primary" : "border-border text-secondary"}`}>
                ₦{d}
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary">Quantity</label>
          <input required type="number" min={1} max={40} value={quantity} onChange={(e) => setQuantity(e.target.value)}
            className="w-full rounded-md border border-border px-3 py-2 text-sm" />
          <p className="mt-1 text-xs text-secondary/70">Up to 40 PINs per order.</p>
        </div>

        <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
          {plansLoading ? (
            <span className="text-secondary/60">Loading price…</span>
          ) : priceError ? (
            <span className="text-destructive">{priceError}</span>
          ) : totalPriceKobo != null ? (
            <div className="flex items-center justify-between">
              <span className="text-secondary/70">
                {formatNaira(unitPriceKobo!)} × {parsedQuantity}
              </span>
              <span className="font-semibold text-secondary">You'll pay {formatNaira(totalPriceKobo)}</span>
            </div>
          ) : null}
        </div>

        {/* RETENTION FEATURE: admin promo/coupon codes. */}
        <PromoCodeField
          serviceType="epin"
          amountKobo={totalPriceKobo}
          code={promoCode}
          onCodeChange={setPromoCode}
          onValidated={setPromoValidated}
          disabled={loading}
        />

        <div>
          <label className="mb-2 block text-sm font-medium text-secondary dark:text-foreground">Transaction PIN</label>
          <PinKeypad value={pin} onChange={setPin} disabled={loading} />
        </div>

        <button type="submit" disabled={loading || plansLoading || unitPriceKobo == null}
          className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
          {loading ? "Processing..." : "Buy ePIN"}
        </button>
      </form>
      <PurchaseReviewDialog
        open={reviewOpen}
        title="Review ePIN purchase"
        description="Check the network, denomination, quantity, and estimated total before continuing."
        rows={[
          { label: "Network", value: network },
          { label: "Denomination", value: `₦${Number(denomination).toLocaleString()}` },
          { label: "Quantity", value: String(parsedQuantity) },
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
