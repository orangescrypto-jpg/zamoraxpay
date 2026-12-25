// app/(dashboard)/dashboard/services/electricity/page.tsx
// Phase 10 redesign: disco logo grid (BillerPicker), prepaid/postpaid
// toggle, and a provider-backed verified-name + address card (mySubwallet
// meter validation via our authenticated /api/verify/meter route) shown
// before the PIN step. Every previous behavior is kept: live fee quote,
// recurring schedule, token display, review dialog.
"use client"

import { useEffect, useRef, useState } from "react"
import { ResultBanner } from "@/components/ui/result-banner"
import { PinKeypad } from "@/components/ui/pin-keypad"
import Link from "next/link"
import { createClient } from "@/src/services/providers/supabase/client"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { BillerPicker } from "@/components/dashboard/BillerPicker"
import { PromoCodeField, type ValidatedPromo } from "@/components/dashboard/PromoCodeField"
import { BadgeCheck, ShieldAlert } from "lucide-react"

const BILLERS = ["IKEDC", "EKEDC", "AEDC", "PHEDC", "IBEDC", "KEDCO"]
const FREQUENCIES = [
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly" },
] as const

interface DeliveredData {
  token?: string
  units?: string
  deliveryNote?: string
}

interface MeterVerification {
  available: boolean
  verified?: boolean
  name?: string
  address?: string
  message?: string
}

export default function ElectricityPage() {
  const [biller, setBiller] = useState(BILLERS[0])
  const [meterNumber, setMeterNumber] = useState("")
  const [meterType, setMeterType] = useState<"prepaid" | "postpaid">("prepaid")
  const [amount, setAmount] = useState("")
  const [pin, setPin] = useState("")
  // RETENTION FEATURE — checkout promo code (validated read-only here;
  // the server re-validates at purchase time inside purchaseFlow).
  const [promoCode, setPromoCode] = useState("")
  const [promoValidated, setPromoValidated] = useState<ValidatedPromo | null>(null)
  const [loading, setLoading] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)
  const [deliveredData, setDeliveredData] = useState<DeliveredData | null>(null)

  // Provider-backed verification (Phase 5): mySubwallet meter validation
  // through OUR authenticated route, debounced while typing. Optional - a
  // failed verification warns but never blocks (other providers stay usable).
  const [verification, setVerification] = useState<MeterVerification | null>(null)
  const [verifying, setVerifying] = useState(false)

  // Recurring/scheduled payment options - lets a user set this bill up
  // to run automatically instead of paying manually every cycle, the
  // same way auto-reload already works for data plans.
  const [makeRecurring, setMakeRecurring] = useState(false)
  const [frequency, setFrequency] = useState<"daily" | "weekly" | "monthly">("monthly")
  const [scheduleNote, setScheduleNote] = useState<{ success: boolean; message: string } | null>(null)

  // Live fee preview - recalculated as the customer types an amount,
  // so the total they'll actually be charged is visible before they
  // ever reach the PIN field, instead of them finding out only after
  // an "insufficient balance" failure or an unexplained debit.
  const [quote, setQuote] = useState<{ amountKobo: number; convenienceFeeKobo: number; totalKobo: number } | null>(null)
  const [quoteLoading, setQuoteLoading] = useState(false)
  const submittingRef = useRef(false)

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  useEffect(() => {
    const digits = meterNumber.replace(/\D/g, "")
    setVerification(null)
    if (digits.length < 8) return
    const handle = setTimeout(async () => {
      setVerifying(true)
      try {
        const headers = await getAuthHeader()
        const res = await fetch("/api/verify/meter", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ biller, meterNumber: digits, meterType }),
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meterNumber, biller, meterType])

  useEffect(() => {
    let active = true
    const amountKobo = Math.round(parseFloat(amount) * 100)
    setQuote(null)
    if (!amountKobo || amountKobo <= 0) {
      setQuoteLoading(false)
      return () => { active = false }
    }
    const handle = setTimeout(async () => {
      if (active) setQuoteLoading(true)
      try {
        const headers = await getAuthHeader()
        const res = await fetch("/api/vtu/quote", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ serviceType: "electricity", networkOrBiller: biller, amountKobo }),
        })
        if (active && res.ok) setQuote(await res.json())
      } catch {
        // The preview is optional. The purchase endpoint validates the final charge.
      } finally {
        if (active) setQuoteLoading(false)
      }
    }, 400)
    return () => { active = false; clearTimeout(handle) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amount, biller])

  async function scheduleRecurringPayment(amountKobo: number) {
    setScheduleNote(null)
    try {
      const headers = await getAuthHeader()

      // Auto-reload rules run against a saved beneficiary, so make sure
      // one exists for this biller + meter number before creating the rule.
      const beneficiaryRes = await fetch("/api/beneficiaries", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          serviceType: "electricity",
          networkOrBiller: biller,
          recipient: meterNumber,
          nickname: `${biller} - ${meterNumber}`,
        }),
      })
      const beneficiaryData = await beneficiaryRes.json()
      if (!beneficiaryRes.ok || !beneficiaryData.id) {
        setScheduleNote({ success: false, message: beneficiaryData.error ?? "Could not save meter for scheduling" })
        return
      }

      const ruleRes = await fetch("/api/auto-reload", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          beneficiaryId: beneficiaryData.id,
          serviceType: "electricity",
          planCode: meterType,
          amountKobo,
          frequency,
        }),
      })
      const ruleData = await ruleRes.json()
      if (!ruleRes.ok) {
        setScheduleNote({ success: false, message: ruleData.error ?? "Could not set up the schedule" })
        return
      }

      setScheduleNote({ success: true, message: `Scheduled. This bill will now run ${frequency}.` })
    } catch {
      setScheduleNote({ success: false, message: "Could not set up the schedule" })
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (submittingRef.current || loading) return
    setReviewOpen(true)
  }

  async function confirmPurchaseReview() {
    if (submittingRef.current || loading) return
    setReviewOpen(false)
    submittingRef.current = true
    setResult(null)
    setDeliveredData(null)
    setScheduleNote(null)
    setLoading(true)

    try {
      const amountKobo = Math.round(parseFloat(amount) * 100)
      const headers = await getAuthHeader()
      const res = await fetch("/api/vtu/electricity", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          biller,
          meterNumber,
          meterType,
          amountKobo,
          transactionPin: pin,
          // RETENTION FEATURE — promo code (sent only when validated).
          promoCode: promoValidated ? promoValidated.code : undefined,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok && !data.message && !data.error) throw new Error("We could not process this payment. Please try again.")
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "We could not process this payment." })

      if (data.success) {
        if (data.deliveredData) setDeliveredData(data.deliveredData)
        if (makeRecurring) await scheduleRecurringPayment(amountKobo)
        setMeterNumber("")
        setAmount("")
        setPin("")
        setVerification(null)
        setPromoValidated(null)
        setPromoCode("")
      }
    } catch (error) {
      setResult({ success: false, message: error instanceof Error ? error.message : "A connection error occurred. Please try again." })
    } finally {
      submittingRef.current = false
      setLoading(false)
    }
  }
  return (
    <div className="container max-w-md py-8">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-2xl font-heading font-bold text-secondary">Pay Electricity</h1>
        <Link href="/dashboard/services/scheduled-bills" className="text-xs font-medium text-primary underline">
          Scheduled payments
        </Link>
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

      {scheduleNote && (
        <ResultBanner
          className="mb-4"
          variant={scheduleNote.success ? "success" : "error"}
          message={scheduleNote.message}
        />
      )}

      {deliveredData?.token && (
        <div className="mb-4 space-y-2 rounded-md border border-accent/30 bg-accent/5 p-4">
          <p className="text-sm font-semibold text-secondary">Your prepaid token</p>
          <div className="rounded-md bg-white p-3 font-mono text-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="tracking-widest">{deliveredData.token}</span>
              <button
                type="button"
                onClick={() => navigator.clipboard?.writeText(deliveredData.token!)}
                className="shrink-0 rounded border border-border px-2 py-1 text-xs font-sans text-secondary hover:bg-muted"
              >
                Copy
              </button>
            </div>
            {deliveredData.units && (
              <p className="mt-1 text-xs font-sans text-secondary/70">Units: {deliveredData.units}</p>
            )}
          </div>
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
          <label className="mb-1 block text-sm font-medium text-secondary">Distribution company</label>
          {/* Phase 10 redesign: disco logo grid replaces the select. */}
          <BillerPicker
            options={BILLERS.map((b) => ({ value: b, label: b }))}
            value={biller}
            onChange={setBiller}
            logoKind="disco"
            columns={3}
            ariaLabel="Electricity distribution company"
          />
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary">Meter type</label>
          <div className="grid grid-cols-2 gap-2">
            {(["prepaid", "postpaid"] as const).map((t) => (
              <button type="button" key={t} onClick={() => setMeterType(t)}
                className={`rounded-md border py-2 text-sm font-medium capitalize transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary active:scale-95 ${meterType === t ? "border-primary bg-primary/10 text-primary ring-1 ring-primary" : "border-border text-secondary"}`}>
                {t}
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary">Meter number</label>
          <input required value={meterNumber} onChange={(e) => setMeterNumber(e.target.value)} inputMode="numeric"
            className="w-full rounded-md border border-border px-3 py-2 text-sm" />
          {verifying && (
            <p className="mt-1 text-xs text-muted-foreground">Checking this meter number...</p>
          )}
          {verification?.available && verification.verified && verification.name && (
            <div className="mt-2 rounded-md border border-emerald-300 bg-emerald-50 p-2.5 text-sm text-emerald-900 dark:border-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-100">
              <p className="flex items-center gap-2">
                <BadgeCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  Verified: <span className="font-semibold">{verification.name}</span> ({biller}, {meterType})
                </span>
              </p>
              {verification.address && <p className="mt-1 pl-6 text-xs text-emerald-800 dark:text-emerald-200">{verification.address}</p>}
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
          <label className="mb-1 block text-sm font-medium text-secondary">Amount (₦)</label>
          <input required type="number" value={amount} onChange={(e) => setAmount(e.target.value)}
            className="w-full rounded-md border border-border px-3 py-2 text-sm" />
          {quoteLoading && (
            <p className="mt-1 text-xs text-muted-foreground">Calculating total...</p>
          )}
          {!quoteLoading && quote && (
            <div className="mt-2 space-y-1 rounded-md bg-muted/50 p-2 text-xs text-secondary">
              <div className="flex justify-between">
                <span>Amount</span>
                <span>₦{(quote.amountKobo / 100).toLocaleString()}</span>
              </div>
              {quote.convenienceFeeKobo > 0 && (
                <div className="flex justify-between">
                  <span>Transaction fee</span>
                  <span>₦{(quote.convenienceFeeKobo / 100).toLocaleString()}</span>
                </div>
              )}
              <div className="flex justify-between border-t border-border/60 pt-1 font-semibold">
                <span>Total to be charged</span>
                <span>₦{(quote.totalKobo / 100).toLocaleString()}</span>
              </div>
            </div>
          )}
        </div>

        <div className="rounded-md border border-border p-3">
          <label className="flex items-center gap-2 text-sm font-medium text-secondary">
            <input
              type="checkbox"
              checked={makeRecurring}
              onChange={(e) => setMakeRecurring(e.target.checked)}
              className="h-4 w-4"
            />
            Make this a recurring payment
          </label>

          {makeRecurring && (
            <div className="mt-3">
              <label className="mb-1 block text-xs font-medium text-secondary">How often</label>
              <div className="grid grid-cols-3 gap-2">
                {FREQUENCIES.map((f) => (
                  <button
                    type="button"
                    key={f.value}
                    onClick={() => setFrequency(f.value)}
                    className={`rounded-md border py-1.5 text-xs font-medium ${
                      frequency === f.value ? "border-primary bg-primary/10 text-primary" : "border-border text-secondary"
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              <p className="mt-2 text-xs text-muted-foreground">
                Every {frequency === "daily" ? "day" : frequency === "weekly" ? "week" : "month"}, this same
                amount will be paid to this meter automatically using your wallet balance. You can pause
                or cancel it anytime from Scheduled Payments.
              </p>
            </div>
          )}
        </div>

        {/* RETENTION FEATURE: admin promo/coupon codes. */}
        <PromoCodeField
          serviceType="electricity"
          amountKobo={amount ? Math.round(parseFloat(amount) * 100) : null}
          code={promoCode}
          onCodeChange={setPromoCode}
          onValidated={setPromoValidated}
          disabled={loading}
        />

        <div>
          <label className="mb-2 block text-sm font-medium text-secondary dark:text-foreground">Transaction PIN</label>
          <PinKeypad value={pin} onChange={setPin} disabled={loading} />
        </div>

        <button type="submit" disabled={loading}
          className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
          {loading ? "Processing..." : "Pay bill"}
        </button>
      </form>
      <PurchaseReviewDialog
        open={reviewOpen}
        title="Review electricity payment"
        description="Confirm the meter details and charge before paying."
        rows={[
          { label: "Distribution company", value: biller },
          { label: "Customer", value: verification?.available && verification.verified && verification.name ? verification.name : "Not verified" },
          { label: "Meter number", value: meterNumber.trim() },
          { label: "Meter type", value: meterType },
          { label: "Amount", value: amount.trim() ? `₦${Number(amount).toLocaleString()}` : "Not provided" },
          ...(quote && quote.amountKobo === Math.round(Number(amount) * 100) ? [{ label: "Estimated total", value: `₦${(quote.totalKobo / 100).toLocaleString()}` }] : []),
          ...(makeRecurring ? [{ label: "Repeat schedule", value: frequency }] : []),
          // RETENTION FEATURE: promo row appears only when validated.
          ...(promoValidated
            ? [{ label: `Promo ${promoValidated.code}`, value: `${promoValidated.discountLabel} — you save ₦${(promoValidated.discountKobo / 100).toLocaleString()}` }]
            : []),
        ]}
        confirmLabel="Confirm payment"
        loading={loading}
        onConfirm={confirmPurchaseReview}
        onCancel={() => setReviewOpen(false)}
      />
    </div>
  )
}
