// app/(dashboard)/dashboard/services/betting/page.tsx
// Phase 10 redesign: betting biller logo grid (BillerPicker) and a
// provider-backed verified account name banner (mySubwallet betting
// validation via our authenticated /api/verify/betting route) shown before
// the PIN step. Amount chips added for quick amounts.
"use client"

import { useEffect, useState } from "react"
import { ResultBanner } from "@/components/ui/result-banner"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { AmountChips } from "@/components/ui/amount-chips"
import { createClient } from "@/src/services/providers/supabase/client"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { BillerPicker } from "@/components/dashboard/BillerPicker"
import { BadgeCheck, ShieldAlert } from "lucide-react"

const PLATFORMS = ["Bet9ja", "SportyBet", "NairaBet", "BetKing", "1xBet"]

interface BettingVerification {
  available: boolean
  verified?: boolean
  name?: string
  message?: string
}

export default function BettingPage() {
  const [platform, setPlatform] = useState(PLATFORMS[0])
  const [accountId, setAccountId] = useState("")
  const [amount, setAmount] = useState("")
  const [pin, setPin] = useState("")
  const [loading, setLoading] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)
  const [verification, setVerification] = useState<BettingVerification | null>(null)
  const [verifying, setVerifying] = useState(false)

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
        body: JSON.stringify({ platform, accountId, amountKobo: Math.round(parseFloat(amount) * 100), transactionPin: pin }),
      })
      const data = await res.json()
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "The purchase could not be completed." })
      if (data.success) { setAccountId(""); setAmount(""); setPin(""); setVerification(null) }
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
          <BillerPicker
            options={PLATFORMS.map((p) => ({ value: p, label: p }))}
            value={platform}
            onChange={setPlatform}
            logoKind="betting"
            columns={3}
            ariaLabel="Betting platform"
          />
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
          <AmountChips className="mt-3" value={amount} onSelect={(n) => setAmount(String(n))} />
        </div>

        <div>
          <label className="mb-2 block text-sm font-medium text-secondary dark:text-foreground">Transaction PIN</label>
          <PinKeypad value={pin} onChange={setPin} disabled={loading} />
        </div>

        <button type="submit" disabled={loading}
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
        ]}
        confirmLabel="Fund wallet"
        loading={loading}
        onConfirm={confirmPurchaseReview}
        onCancel={() => setReviewOpen(false)}
      />
    </div>
  )
}
