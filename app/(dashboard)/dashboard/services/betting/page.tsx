// app/(dashboard)/dashboard/services/betting/page.tsx
// app/(dashboard)/dashboard/services/betting/page.tsx
// Phase 10 redesign: betting biller logo grid (BillerPicker) and a
// provider-backed verified account name banner (mySubwallet betting
// validation via our authenticated /api/verify/betting route) shown before
// the PIN step. Amount chips added for quick amounts.
//
// The platform grid is now DYNAMIC: GET /api/vtu/betting/platforms unions
// the platforms both providers' synced catalogs actually offer (mySubwallet
// bettingBillerIds + ClubKonnect clubkonnectBettingCodes, deduped, only from
// enabled providers), so a platform the checkout offers is always one at
// least one provider can fulfil. FALLBACK_PLATFORMS below is the
// loading-state fallback only — shown until the fetch answers (and kept if
// it fails), never a substitute for an authoritative empty result.
"use client"

import { useEffect, useState } from "react"
import { ResultBanner } from "@/components/ui/result-banner"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { AmountChips } from "@/components/ui/amount-chips"
import { createClient } from "@/src/services/providers/supabase/client"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { BillerPicker } from "@/components/dashboard/BillerPicker"
import { BadgeCheck, ShieldAlert } from "lucide-react"
import { PromoCodeField, type ValidatedPromo } from "@/components/dashboard/PromoCodeField"

const FALLBACK_PLATFORMS = ["Bet9ja", "SportyBet", "NairaBet", "BetKing", "1xBet"]

interface BettingVerification {
  available: boolean
  verified?: boolean
  name?: string
  message?: string
}

export default function BettingPage() {
  const [platforms, setPlatforms] = useState<string[]>(FALLBACK_PLATFORMS)
  // True once /api/vtu/betting/platforms has answered (success or failure).
  // Only a successful EMPTY answer means "nothing is purchasable right now";
  // a failed fetch keeps the fallback list so the page never dead-ends on a
  // network hiccup.
  const [platformsLoaded, setPlatformsLoaded] = useState(false)
  const [platform, setPlatform] = useState(FALLBACK_PLATFORMS[0])
  const [accountId, setAccountId] = useState("")
  const [amount, setAmount] = useState("")
  const [pin, setPin] = useState("")
  const [loading, setLoading] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)
  const [verification, setVerification] = useState<BettingVerification | null>(null)
  const [verifying, setVerifying] = useState(false)
  // Live fee quote (same pattern as the electricity page): the admin-set
  // convenience fee from pricing_policies' 'betting' row on top of the
  // typed amount. Shown before the PIN step so the customer always sees
  // the exact total the purchase will charge — a fee configured by the
  // admin is never silently added on top of what the review shows.
  const [quote, setQuote] = useState<{ amountKobo: number; convenienceFeeKobo: number; totalKobo: number } | null>(null)
  const [quoteLoading, setQuoteLoading] = useState(false)
  // RETENTION FEATURE: checkout promo code (validated read-only here;
  // the server re-validates inside purchaseFlow).
  const [promoCode, setPromoCode] = useState("")
  const [promoValidated, setPromoValidated] = useState<ValidatedPromo | null>(null)

  // Load the dynamic platform list on mount.
  useEffect(() => {
    let cancelled = false
    async function loadPlatforms() {
      try {
        const supabase = createClient()
        const { data: { session } } = await supabase.auth.getSession()
        const res = await fetch("/api/vtu/betting/platforms", {
          headers: { Authorization: `Bearer ${session?.access_token ?? ""}` },
        })
        if (!cancelled && res.ok) {
          const data = await res.json()
          if (Array.isArray(data.platforms)) {
            if (data.platforms.length > 0) {
              setPlatforms(data.platforms)
              // Keep the customer's selection when it still exists; otherwise
              // land on the first offered platform instead of a stale default.
              setPlatform((prev) => (data.platforms.includes(prev) ? prev : data.platforms[0]))
            }
            // An empty list is recorded as-is: platformsLoaded + empty = the
            // "nothing available" state below. The fallback list is NOT
            // restored — those platforms are exactly what nobody offers.
            setPlatformsLoaded(true)
          }
        }
      } catch {
        // Network hiccup: keep the fallback list, stay selectable.
      } finally {
        if (!cancelled) setPlatformsLoaded(true)
      }
    }
    loadPlatforms()
    return () => {
      cancelled = true
    }
  }, [])

  // Debounced quote preview for the current amount + platform.
  useEffect(() => {
    let active = true
    const amountKobo = Math.round(parseFloat(amount) * 100)
    setQuote(null)
    if (!amountKobo || amountKobo <= 0) {
      setQuoteLoading(false)
      return () => {
        active = false
      }
    }
    const handle = setTimeout(async () => {
      if (active) setQuoteLoading(true)
      try {
        const supabase = createClient()
        const { data: { session } } = await supabase.auth.getSession()
        const res = await fetch("/api/vtu/quote", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token ?? ""}` },
          body: JSON.stringify({ serviceType: "betting", networkOrBiller: platform, amountKobo }),
        })
        if (active && res.ok) setQuote(await res.json())
      } catch {
        // The preview is optional. The purchase endpoint validates the final charge.
      } finally {
        if (active) setQuoteLoading(false)
      }
    }, 400)
    return () => {
      active = false
      clearTimeout(handle)
    }
  }, [amount, platform])

  // Provider-backed verification (Phase 5): mySubwallet's /api/verifybetting
  // through OUR authenticated route, debounced while typing. Optional.
  useEffect(() => {
    setVerification(null)
    const trimmed = accountId.trim()
    if (trimmed.length < 3) return
    const handle = setTimeout(async () => {
      setVerifying(true)
      try {
        const supabase = createClient()
        const { data: { session } } = await supabase.auth.getSession()
        const res = await fetch("/api/verify/betting", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token ?? ""}` },
          body: JSON.stringify({ biller: platform, customerId: trimmed }),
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
  }, [accountId, platform])

  async function confirmPurchaseReview() {
    if (loading) return
    setReviewOpen(false)
    setLoading(true)
    setResult(null)
    try {
      const supabase = createClient()
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch("/api/vtu/betting", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ platform, accountId, amountKobo: Math.round(parseFloat(amount) * 100), transactionPin: pin, promoCode: promoValidated ? promoValidated.code : undefined }),
      })
      const data = await res.json()
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "The purchase could not be completed." })
      if (data.success) { setAccountId(""); setAmount(""); setPin(""); setVerification(null); setPromoValidated(null); setPromoCode("") }
    } catch (err) {
      setResult({ success: false, message: err instanceof Error ? err.message : "Betting wallet funding failed. Please try again." })
    } finally {
      setLoading(false)
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setResult(null)
    if (!accountId.trim() || !amount || parseFloat(amount) < 50) {
      setResult({ success: false, message: "Enter the account ID and an amount of at least ₦50." })
      return
    }
    setReviewOpen(true)
  }

  return (
    <div className="container max-w-md py-8">
      <h1 className="mb-6 text-2xl font-heading font-bold text-secondary">Fund Betting Wallet</h1>

      {result && (
        <ResultBanner
          className="mb-4"
          variant={result.success ? "success" : "error"}
          title={result.success ? "Success" : "Purchase failed"}
          message={result.message}
          onDismiss={() => setResult(null)}
        />
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="mb-1 block text-sm font-medium text-secondary">Platform</label>
          {platformsLoaded && platforms.length === 0 ? (
            <p className="rounded-md border border-amber-300 bg-amber-50 p-2.5 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100">
              No betting platforms are available right now. Please try again later.
            </p>
          ) : (
            <BillerPicker
              options={platforms.map((p) => ({ value: p, label: p }))}
              value={platforms.includes(platform) ? platform : platforms[0] ?? ""}
              onChange={setPlatform}
              logoKind="betting"
              columns={3}
              ariaLabel="Betting platform"
            />
          )}
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary">Account ID / User ID</label>
          <input required value={accountId} onChange={(e) => setAccountId(e.target.value)}
            className="w-full rounded-md border border-border px-3 py-2 text-sm" />
          {verifying && (
            <p className="mt-1 text-xs text-muted-foreground">Checking this account...</p>
          )}
          {verification?.available && verification.verified && verification.name && (
            <div className="mt-2 flex items-center gap-2 rounded-md border border-emerald-300 bg-emerald-50 p-2.5 text-sm text-emerald-900 dark:border-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-100">
              <BadgeCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                Verified: <span className="font-semibold">{verification.name}</span> on {platform}
              </span>
            </div>
          )}
          {verification?.available && verification.verified === false && verification.message && (
            <div className="mt-2 flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100">
              <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{verification.message} Double-check the account ID before you pay.</span>
            </div>
          )}
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary">Amount (₦)</label>
          <input required type="number" value={amount} onChange={(e) => setAmount(e.target.value)} min={50}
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
          <AmountChips className="mt-3" value={amount} onSelect={(n) => setAmount(String(n))} />
        </div>

        {/* RETENTION FEATURE: admin promo/coupon codes. */}
        <PromoCodeField
          serviceType="betting"
          amountKobo={Number(amount) > 0 ? Math.round(Number(amount) * 100) : null}
          code={promoCode}
          onCodeChange={setPromoCode}
          onValidated={setPromoValidated}
          disabled={loading}
        />

        <div>
          <label className="mb-2 block text-sm font-medium text-secondary dark:text-foreground">Transaction PIN</label>
          <PinKeypad value={pin} onChange={setPin} disabled={loading} />
        </div>

        <button type="submit" disabled={loading || (platformsLoaded && platforms.length === 0)}
          className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
          {loading ? "Processing..." : "Fund wallet"}
        </button>
      </form>
      <PurchaseReviewDialog
        open={reviewOpen}
        title="Review betting funding"
        description="Check the platform, account, and amount before continuing."
        rows={[
          { label: "Platform", value: platform },
          { label: "Account ID", value: accountId.trim() },
          { label: "Account name", value: verification?.available && verification.verified && verification.name ? verification.name : "Not verified" },
          { label: "Amount", value: amount.trim() ? `₦${Number(amount).toLocaleString()}` : "Not provided" },
          // Only shown when the quote is for the amount currently typed — a
          // stale quote never misstates the total the customer confirms.
          ...(quote && quote.amountKobo === Math.round(Number(amount) * 100)
            ? [{ label: "Estimated total", value: `₦${(quote.totalKobo / 100).toLocaleString()}` }]
            : []),
          // RETENTION FEATURE: promo row appears only when validated.
          ...(promoValidated
            ? [{ label: `Promo ${promoValidated.code}`, value: `${promoValidated.discountLabel}, you save ₦${(promoValidated.discountKobo / 100).toLocaleString()}` }]
            : []),
        ]}
        confirmLabel="Fund wallet"
        loading={loading}
        onConfirm={confirmPurchaseReview}
        onCancel={() => setReviewOpen(false)}
      />
    </div>
  )
}
