// app/(dashboard)/ambassador/dashboard/page.tsx
// Ambassador earnings dashboard (visible once approved): current rate,
// this month's qualifying referrals vs the next tier threshold,
// commission earned, tier bonuses earned, the withdrawable ambassador
// balance, and a "Request payout" action that feeds the EXISTING
// withdrawal flow (PIN + funding-source guardrail server-side, admin
// approve/reject/mark-paid in the usual /admin/withdrawals queue).

"use client"

import { useCallback, useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { Loader2, BadgeCheck, Trophy, ArrowUpRight, Wallet } from "lucide-react"
import { createClient } from "@/src/services/providers/supabase/client"
import { useAuth } from "@/hooks/useAuth"
import { formatNaira, formatDate } from "@/lib/utils"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { ResultBanner } from "@/components/ui/result-banner"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"

interface AmbassadorPayload {
  status: "none" | "pending" | "approved" | "rejected" | "suspended"
  dashboard?: {
    commissionPct: number
    flatBonusKobo: number
    referralsThisMonth: number
    reachedTier: { label: string; minReferrals: number; bonusKobo: number } | null
    nextTier: { label: string; minReferrals: number; bonusKobo: number } | null
    commissionEarnedTotalKobo: number
    commissionEarnedThisMonthKobo: number
    tierBonusesTotalKobo: number
    tierBonusesThisMonthKobo: number
    withdrawableKobo: number
    payouts: Array<{
      id: string
      amount_kobo: number
      net_amount_kobo: number
      status: string
      bank_name: string
      account_number: string
      created_at: string
      rejection_reason: string | null
    }>
  }
}

interface FundingSource {
  id: string
  account_number: string
  account_name: string | null
  bank_name: string | null
  bank_code: string | null
}

export default function AmbassadorDashboardPage() {
  const router = useRouter()
  const { isAuthenticated, loading: authLoading } = useAuth()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [payload, setPayload] = useState<AmbassadorPayload | null>(null)
  const [sources, setSources] = useState<FundingSource[]>([])
  const [selectedAccount, setSelectedAccount] = useState("")
  const [amount, setAmount] = useState("")
  const [pin, setPin] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)
  const [cancellingId, setCancellingId] = useState<string | null>(null)

  useEffect(() => {
    if (!authLoading && !isAuthenticated) {
      router.replace("/login?redirect=/ambassador/dashboard")
    }
  }, [authLoading, isAuthenticated, router])

  async function getAuthHeader() {
    const supabase = createClient()
    const {
      data: { session },
    } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const headers = await getAuthHeader()
      const [ambRes, sourcesRes] = await Promise.all([
        fetch("/api/ambassador", { headers }),
        fetch("/api/wallet/funding-sources", { headers }),
      ])
      const ambData = await ambRes.json()
      const sourcesData = await sourcesRes.json()
      if (!ambRes.ok) throw new Error(ambData.error ?? "Could not load your ambassador stats")
      setPayload(ambData)
      setSources(sourcesData.sources ?? [])
      if (sourcesData.sources?.length === 1) setSelectedAccount(sourcesData.sources[0].id)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load your ambassador stats")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!authLoading && isAuthenticated) load()
  }, [authLoading, isAuthenticated, load])

  const dashboard = payload?.dashboard
  const status = payload?.status ?? "none"

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setResult(null)
    const source = sources.find((s) => s.id === selectedAccount)
    if (!source) {
      setResult({ success: false, message: "Please select an account you've funded from before" })
      return
    }
    const amountKobo = Math.round(parseFloat(amount) * 100)
    if (!Number.isFinite(amountKobo) || amountKobo <= 0) {
      setResult({ success: false, message: "Enter a valid amount" })
      return
    }
    if (dashboard && amountKobo > dashboard.withdrawableKobo) {
      setResult({ success: false, message: `You can withdraw up to ${formatNaira(dashboard.withdrawableKobo)} right now` })
      return
    }
    setReviewOpen(true)
  }

  async function cancelPayout(withdrawalId: string) {
    setCancellingId(withdrawalId)
    setResult(null)
    try {
      const res = await fetch(`/api/ambassador/payout/${withdrawalId}/cancel`, {
        method: "POST",
        headers: await getAuthHeader(),
      })
      const data = await res.json().catch(() => ({}))
      setResult({ success: res.ok && data.success, message: data.message ?? "Could not cancel this payout request" })
      if (res.ok && data.success) await load()
    } catch {
      setResult({ success: false, message: "Could not cancel this payout request. Check your connection and try again." })
    } finally {
      setCancellingId(null)
    }
  }

  async function confirmPayout() {
    const source = sources.find((s) => s.id === selectedAccount)
    if (!source) return
    setSubmitting(true)
    setReviewOpen(false)
    try {
      const res = await fetch("/api/ambassador/payout", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(await getAuthHeader()) },
        body: JSON.stringify({
          amountKobo: Math.round(parseFloat(amount) * 100),
          bankName: source.bank_name ?? "",
          accountNumber: source.account_number,
          accountName: source.account_name ?? "",
          bankCode: source.bank_code ?? undefined,
          transactionPin: pin,
        }),
      })
      const data = await res.json().catch(() => ({}))
      setResult({ success: res.ok && data.success, message: data.message ?? data.error ?? "" })
      if (res.ok && data.success) {
        setAmount("")
        setPin("")
        await load()
      }
    } catch {
      setResult({ success: false, message: "Could not submit your payout request. Check your connection and try again." })
    } finally {
      setSubmitting(false)
    }
  }

  if (authLoading || loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    )
  }

  // Only approved ambassadors see the dashboard; everyone else gets a
  // status card pointing at the application page.
  if (status !== "approved" || !dashboard) {
    return (
      <div className="mx-auto max-w-xl px-4 py-12">
        <div className="rounded-2xl border border-border bg-card p-6 text-center shadow-sm">
          <BadgeCheck className="mx-auto h-8 w-8 text-primary" />
          <h1 className="mt-3 text-lg font-bold text-secondary-text">Ambassador Program</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {status === "pending"
              ? "Your application is under review. Check back here once it is approved."
              : status === "rejected"
                ? "Your previous application was declined, but you can apply again at any time."
                : status === "suspended"
                  ? "Your ambassador access is currently suspended. Contact support."
                  : "You have not applied yet. See what ambassadors earn and apply in a few minutes."}
          </p>
          <Link href="/ambassador/apply" className="mt-4 inline-block rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground">
            {status === "rejected" ? "Re-apply" : "Apply now"}
          </Link>
        </div>
      </div>
    )
  }

  const nextTier = dashboard.nextTier
  const progress =
    nextTier && nextTier.minReferrals > 0
      ? Math.min(100, Math.round((dashboard.referralsThisMonth / nextTier.minReferrals) * 100))
      : 100

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <h1 className="text-2xl font-bold text-primary">Ambassador dashboard</h1>
      <p className="mt-1 text-sm text-secondary-text">Your commission, tier progress and cash payouts in one place.</p>

      {loadError && (
        <div role="alert" className="mt-4 rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          {loadError}{" "}
          <button type="button" onClick={load} className="font-semibold underline">
            Try again
          </button>
        </div>
      )}

      {result && (
        <div className="mt-4">
          <ResultBanner
            variant={result.success ? "success" : "error"}
            title={result.success ? "Request submitted" : "Payout request failed"}
            message={result.message}
            onDismiss={() => setResult(null)}
          />
        </div>
      )}

      {/* Current rate */}
      <div className="mt-6 rounded-2xl bg-gradient-to-br from-emerald-600 to-emerald-800 p-6 text-white shadow-lg shadow-emerald-900/10">
        <div className="flex items-center gap-2 text-sm font-medium text-emerald-100">
          <BadgeCheck className="h-4 w-4" />
          Your ambassador rate
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-x-6 gap-y-2">
          <div>
            <p className="text-3xl font-bold tracking-tight">{dashboard.commissionPct}%</p>
            <p className="mt-1 text-xs text-emerald-100/80">commission on every purchase your referrals make</p>
          </div>
          <div>
            <p className="text-xl font-bold tracking-tight">{formatNaira(dashboard.flatBonusKobo)}</p>
            <p className="mt-1 text-xs text-emerald-100/80">flat bonus per referral&apos;s first purchase</p>
          </div>
        </div>
      </div>

      {/* Tier progress */}
      <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
          <div className="flex items-center gap-2 text-sm font-semibold text-secondary-text">
            <Trophy className="h-4 w-4 text-amber-500" />
            This month&apos;s referrals
          </div>
          <p className="mt-2 text-3xl font-bold tracking-tight text-secondary-text">{dashboard.referralsThisMonth}</p>
          {nextTier ? (
            <>
              <p className="mt-1 text-xs text-muted-foreground">
                {nextTier.minReferrals - dashboard.referralsThisMonth} more to reach {nextTier.label} ({formatNaira(nextTier.bonusKobo)} bonus)
              </p>
              <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-muted">
                <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${progress}%` }} />
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{progress}% of the way to {nextTier.label}</p>
            </>
          ) : (
            <p className="mt-1 text-xs text-muted-foreground">
              {dashboard.reachedTier
                ? `Top tier reached: ${dashboard.reachedTier.label}. Every enabled tier threshold is met.`
                : "No tiers configured yet by the admin."}
            </p>
          )}
          {dashboard.reachedTier && (
            <p className="mt-2 text-xs font-medium text-accent">Currently at tier: {dashboard.reachedTier.label}</p>
          )}
        </div>

        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
          <div className="flex items-center gap-2 text-sm font-semibold text-secondary-text">
            <Wallet className="h-4 w-4 text-primary" />
            Withdrawable earnings
          </div>
          <p className="mt-2 text-3xl font-bold tracking-tight text-secondary-text">{formatNaira(dashboard.withdrawableKobo)}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Already sitting in your wallet and spendable on bills right now. Request a payout only if you want it
            sent to your bank instead - you can cancel a pending request to bring it back to the wallet.
          </p>
        </div>
      </div>

      {/* Earnings summary */}
      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
          <p className="text-xs text-muted-foreground">Commission earned</p>
          <p className="mt-1 text-lg font-bold text-secondary-text">{formatNaira(dashboard.commissionEarnedTotalKobo)}</p>
          <p className="text-xs text-muted-foreground">{formatNaira(dashboard.commissionEarnedThisMonthKobo)} this month</p>
        </div>
        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
          <p className="text-xs text-muted-foreground">Tier bonuses</p>
          <p className="mt-1 text-lg font-bold text-secondary-text">{formatNaira(dashboard.tierBonusesTotalKobo)}</p>
          <p className="text-xs text-muted-foreground">{formatNaira(dashboard.tierBonusesThisMonthKobo)} this month</p>
        </div>
      </div>

      {/* Request payout */}
      <div className="mt-6 rounded-2xl border border-border bg-card p-5 shadow-sm">
        <h2 className="text-sm font-semibold text-secondary-text">Request payout</h2>
        {sources.length === 0 ? (
          <p className="mt-3 rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
            Payouts go to a bank account you have funded your wallet from at least once. Fund your wallet from the
            account you want paid into, then come back here.
          </p>
        ) : (
          <form onSubmit={handleSubmit} className="mt-4 space-y-4">
            <div>
              <label className="mb-1 block text-sm font-medium text-secondary-text">Payout to</label>
              <select
                value={selectedAccount}
                onChange={(e) => setSelectedAccount(e.target.value)}
                className="w-full rounded-md border border-border px-3 py-2 text-sm"
              >
                <option value="">Select an account</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.bank_name ?? "Bank"} · {s.account_number}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-sm font-medium text-secondary-text">Amount (₦)</label>
              <input
                required
                type="number"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className="w-full rounded-md border border-border px-3 py-2 text-sm"
              />
              <p className="mt-1 text-xs text-muted-foreground">Available: {formatNaira(dashboard.withdrawableKobo)}</p>
            </div>
            <div>
              <label className="mb-1 block text-sm font-medium text-secondary-text">Transaction PIN</label>
              <PinKeypad value={pin} onChange={setPin} />
            </div>
            <button
              type="submit"
              disabled={submitting || !selectedAccount || !amount || !pin}
              className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              Request payout
            </button>
          </form>
        )}
      </div>

      {/* Payout history */}
      <h2 className="mb-3 mt-8 font-heading font-semibold text-secondary-text">Payout history</h2>
      {dashboard.payouts.length === 0 ? (
        <p className="text-sm text-muted-foreground">No payout requests yet.</p>
      ) : (
        <div className="space-y-2">
          {dashboard.payouts.map((w) => (
            <div key={w.id} className="rounded-lg border border-border p-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-secondary-text">{formatNaira(w.net_amount_kobo)}</span>
                <span
                  className={`text-xs font-medium capitalize ${
                    w.status === "paid"
                      ? "text-accent"
                      : w.status === "rejected" || w.status === "failed"
                        ? "text-destructive"
                        : "text-muted-foreground"
                  }`}
                >
                  {w.status}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                {w.bank_name} · {w.account_number} · {formatDate(w.created_at)}
              </p>
              {w.rejection_reason && <p className="mt-1 text-xs text-destructive">{w.rejection_reason}</p>}
              {w.status === "pending" && (
                <button
                  type="button"
                  onClick={() => cancelPayout(w.id)}
                  disabled={cancellingId === w.id}
                  className="mt-2 text-xs font-semibold text-primary underline disabled:opacity-50"
                >
                  {cancellingId === w.id ? "Cancelling…" : "Cancel and return to wallet"}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <p className="mt-8 flex items-center gap-1 text-xs text-muted-foreground">
        <ArrowUpRight className="h-3.5 w-3.5" />
        Payouts are processed by the team in the same queue as regular withdrawals, usually within 48 hours.
      </p>

      <PurchaseReviewDialog
        open={reviewOpen}
        onCancel={() => setReviewOpen(false)}
        onConfirm={confirmPayout}
        title="Confirm payout request"
        description="The amount is held from your ambassador earnings now and reviewed by the team before the transfer is sent."
        rows={[
          {
            label: "Payout to",
            value: (() => {
              const s = sources.find((x) => x.id === selectedAccount)
              return s ? `${s.bank_name ?? "Bank"} · ${s.account_number}` : ""
            })(),
          },
          { label: "Amount", value: amount ? formatNaira(Math.round(parseFloat(amount) * 100)) : "" },
          { label: "Source", value: "Ambassador earnings" },
        ]}
        confirmLabel="Request payout"
        loading={submitting}
      />
    </div>
  )
}
