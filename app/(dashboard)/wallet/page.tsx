// app/(dashboard)/wallet/page.tsx
"use client"

import { Suspense, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useSearchParams, useRouter } from "next/navigation"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { getJSON, setJSON } from "@/lib/storage"
import { Check, Copy, Eye, EyeOff, Landmark, ShieldCheck } from "lucide-react"
import { AmountChips } from "@/components/ui/amount-chips"
import { FundConfirmDialog } from "@/components/dashboard/FundConfirmDialog"
import { PullToRefresh } from "@/components/shared/PullToRefresh"

const QUICK_AMOUNTS = [50000, 100000, 200000, 500000] // kobo

// Nomba Virtual Account funding: when the fund route responds with a
// virtualAccount (no authorizationUrl), the page renders this "Bank
// Transfer" panel instead of redirecting to a hosted checkout. The
// user copies the account details, transfers from their banking app,
// and the wallet is credited automatically (webhook first, verify
// polling as the safety net).
interface VirtualAccountFunding {
  accountNumber: string
  bankName: string
  accountName: string
  reference: string
}

// Lets the user pick which enabled payment provider to fund with,
// instead of the backend silently auto-selecting one (previously
// always Korapay-first per admin priority). Labels are friendlier
// than the raw provider key for the two currently supported gateways;
// any other enabled provider falls back to its own label from the API.
interface FundingProviderOption {
  providerKey: string
  label: string
}

const PROVIDER_DISPLAY_LABEL: Record<string, string> = {
  korapay: "Card / Bank (Korapay)",
  paystack: "Card / Bank (Paystack)",
  nomba: "Bank Transfer (Nomba)",
}

// Cache-first: wallet balance is the most-visited screen and the most
// critical for user trust. Render the last-known balance instantly on
// mount, then refetch fresh in the background. Short TTL because users
// want to know the current state after a fund/withdraw.
const BALANCE_CACHE_KEY = "zamoraxpay:wallet-balance:v1"
const BALANCE_TTL_MS = 10_000  // 10 seconds

export default function WalletPage() {
  return (
    <Suspense fallback={<PageSkeleton rows={5} />}>
      <WalletPageInner />
    </Suspense>
  )
}

function PageSkeleton({ rows = 5 }: { rows?: number }) {
  return <div className="container max-w-md py-8"><div className="mb-6 h-8 w-36 animate-pulse rounded-lg bg-muted" /><div className="mb-6 h-32 animate-pulse rounded-2xl bg-muted" /><div className="space-y-3">{Array.from({ length: rows }).map((_, i) => <div key={i} className="h-12 animate-pulse rounded-xl bg-muted" />)}</div></div>
}

function WalletPageInner() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const [balanceKobo, setBalanceKobo] = useState<number | null>(null)
  const [balanceError, setBalanceError] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [amount, setAmount] = useState("")
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [verifyStatus, setVerifyStatus] = useState<"idle" | "checking" | "success" | "failed">("idle")
  const [confirmFund, setConfirmFund] = useState(false)
  const [vaFunding, setVaFunding] = useState<VirtualAccountFunding | null>(null)
  const [copiedField, setCopiedField] = useState<string | null>(null)
  const [providerOptions, setProviderOptions] = useState<FundingProviderOption[]>([])
  const [selectedProvider, setSelectedProvider] = useState<string>("")
  const [providersError, setProvidersError] = useState<string | null>(null)
  const [balanceVisible, setBalanceVisible] = useState(() => {
    if (typeof window === "undefined") return true
    try { return localStorage.getItem("zamoraxpay:show-balance") !== "0" } catch { return true }
  })
  const fundingLock = useRef(false)

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.access_token) throw new Error("Your session has expired. Please sign in again.")
    return { Authorization: `Bearer ${session.access_token}` }
  }

  async function loadBalance() {
    setBalanceError(null)
    // Cache-first: render the last-known balance from localStorage, then
    // fetch fresh in the background. Eliminates the "blank pulse" on
    // every wallet page mount.
    const cached = getJSON<number | null>(BALANCE_CACHE_KEY, null)
    if (cached != null) setBalanceKobo(cached)

    try {
      const headers = await getAuthHeader()
      const res = await fetch("/api/wallet/balance", { headers })
      if (!res.ok) throw new Error("We could not load your wallet balance.")
      const data = await res.json()
      const next = typeof data.balanceKobo === "number" ? data.balanceKobo : 0
      setBalanceKobo(next)
      try { setJSON(BALANCE_CACHE_KEY, next, BALANCE_TTL_MS) } catch { /* storage may be unavailable */ }
    } catch (error) {
      // If we already have a cached balance showing, suppress the error
      // state - the user can still see their (stale) balance.
      if (cached == null) {
        setBalanceError(error instanceof Error ? error.message : "We could not load your wallet balance.")
      }
    }
  }

  useEffect(() => {
    loadBalance()
    try { setBalanceVisible(window.localStorage.getItem("zamoraxpay:show-balance") !== "0") } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryCount])

  // Load the list of currently enabled payment providers so the user
  // can pick which one to fund with (e.g. Nomba bank transfer vs
  // Korapay hosted checkout) instead of the backend always picking
  // automatically.
  useEffect(() => {
    let cancelled = false

    async function loadProviders() {
      try {
        const headers = await getAuthHeader()
        const res = await fetch("/api/wallet/fund/providers", { headers })
        const data = await res.json().catch(() => ({}))
        if (cancelled) return
        if (!res.ok || !Array.isArray(data.providers)) {
          setProvidersError("Could not load payment methods.")
          return
        }
        const options: FundingProviderOption[] = data.providers.map(
          (p: { providerKey: string; label?: string }) => ({
            providerKey: p.providerKey,
            label: PROVIDER_DISPLAY_LABEL[p.providerKey] ?? p.label ?? p.providerKey,
          }),
        )
        setProviderOptions(options)
        setSelectedProvider((current) => current || options[0]?.providerKey || "")
      } catch {
        if (!cancelled) setProvidersError("Could not load payment methods.")
      }
    }

    loadProviders()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Safety net: if the user is redirected back from Korapay before the
  // webhook has landed, actively confirm the payment ourselves instead
  // of leaving them staring at a stale balance. Polls briefly since
  // Korapay may report "pending" for a moment after redirect.
  useEffect(() => {
    const funding = searchParams.get("funding")
    const reference = searchParams.get("reference")
    if (funding !== "complete" || !reference) return

    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    setVerifyStatus("checking")

    async function poll(attempt: number) {
      try {
        const headers = await getAuthHeader()
        const res = await fetch(`/api/wallet/fund/verify?reference=${encodeURIComponent(reference!)}`, { headers })
        const data = await res.json().catch(() => ({}))
        if (cancelled) return

        if (res.ok && data.status === "success") {
          setVerifyStatus("success")
          if (typeof data.newBalanceKobo === "number") setBalanceKobo(data.newBalanceKobo)
          router.replace("/wallet")
          return
        }

        if (data.status === "failed") {
          setVerifyStatus("failed")
          return
        }
      } catch {
        if (cancelled) return
      }

      if (attempt < 5) {
        retryTimer = setTimeout(() => { void poll(attempt + 1) }, 2000)
      } else {
        setVerifyStatus("failed")
      }
    }

    poll(0)
    return () => {
      cancelled = true
      if (retryTimer) clearTimeout(retryTimer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Abandoned-tab safety net: the poll() above only runs when the user
  // actually lands back on /wallet?funding=complete&reference=... —
  // i.e. when Korapay's checkout page redirects them. If they instead
  // close or abandon that tab (common with the bank-transfer checkout
  // option: copy the account number, switch to their banking app, pay,
  // never return to that tab), there's no redirect to trigger the poll
  // above, and the webhook becomes the ONLY thing that can credit them.
  // This silently checks, on every plain /wallet visit, whether the
  // signed-in user has any funding attempt that never resolved, and
  // actively re-verifies it — independent of both the webhook and the
  // redirect. See app/api/wallet/fund/reconcile/route.ts.
  useEffect(() => {
    const funding = searchParams.get("funding")
    if (funding === "complete") return // the poll() effect above already covers this visit

    let cancelled = false

    async function reconcile() {
      try {
        const headers = await getAuthHeader()
        const res = await fetch("/api/wallet/fund/reconcile", { headers })
        const data = await res.json().catch(() => ({}))
        if (cancelled || !res.ok) return

        if (typeof data.credited === "number" && data.credited > 0) {
          setVerifyStatus("success")
          if (typeof data.newBalanceKobo === "number") setBalanceKobo(data.newBalanceKobo)
        }
      } catch {
        // Silent — this is a background self-healing check, not a
        // user-initiated action. A failure here just means the balance
        // stays as it already is; nothing for the user to react to.
      }
    }

    reconcile()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Bank Transfer panel polling (Nomba Virtual Account funding): while
  // the panel is open, poll fund/verify for the panel's reference  - 
  // the webhook usually credits first, this catches the case where it
  // is delayed or misconfigured. Gentle cadence (bank transfers take
  // minutes, not seconds), hard stop after ~10 minutes so a tab left
  // idle overnight never burns data; the server-side reconcile check
  // above and the reconciliation cron cover the rest. Mirrors the
  // poll-verify pattern of the funding=complete effect at the top of
  // this file (and hooks/useOrderStatusPolling.ts).
  useEffect(() => {
    if (!vaFunding?.reference) return

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const MAX_POLLS = 40 // 40 x 15s = 10 minutes

    async function poll(attempt: number) {
      try {
        const headers = await getAuthHeader()
        const res = await fetch(`/api/wallet/fund/verify?reference=${encodeURIComponent(vaFunding!.reference)}`, { headers })
        const data = await res.json().catch(() => ({}))
        if (cancelled) return

        if (res.ok && data.status === "success") {
          setVerifyStatus("success")
          if (typeof data.newBalanceKobo === "number") setBalanceKobo(data.newBalanceKobo)
          setVaFunding(null)
          return
        }
        // "pending" = no transfer landed yet, keep waiting. "failed"
        // = reference/VA lookup problem (configuration), stop polling
        // and surface the generic failure banner instead.
        if (data.status === "failed") {
          setVerifyStatus("failed")
          return
        }
      } catch {
        if (cancelled) return
      }

      if (attempt < MAX_POLLS) {
        timer = setTimeout(() => { void poll(attempt + 1) }, 15_000)
      }
    }

    poll(0)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaFunding?.reference])

  async function handleFund() {
    setError(null)
    const amountKobo = Math.round(parseFloat(amount) * 100)
    if (!amountKobo || amountKobo < 10000) {
      setError("Minimum funding amount is ₦100")
      return
    }

    if (fundingLock.current) return
    fundingLock.current = true
    setLoading(true)
    try {
      const headers = await getAuthHeader()
      const res = await fetch("/api/wallet/fund", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ amountKobo, provider: selectedProvider || undefined }),
      })
      const data = await res.json().catch(() => ({}))

      if (!res.ok) {
        setError(data.error ?? "Failed to initialize payment")
        return
      }

      // Branch 1: Nomba Virtual Account model - no redirect exists.
      // Show the dedicated bank account and start polling for the
      // credit instead of navigating away.
      if (data.virtualAccount?.accountNumber && typeof data.reference === "string") {
        setVaFunding({
          accountNumber: String(data.virtualAccount.accountNumber),
          bankName: String(data.virtualAccount.bankName ?? ""),
          accountName: String(data.virtualAccount.accountName ?? ""),
          reference: data.reference,
        })
        setAmount("")
        return
      }

      // Branch 2: hosted-checkout model (Korapay/Paystack) - redirect.
      if (typeof data.authorizationUrl !== "string" || !data.authorizationUrl) {
        setError("The payment provider did not return a checkout link. Please try again.")
        return
      }
      window.location.href = data.authorizationUrl
    } catch (error) {
      setError(error instanceof Error ? error.message : "We could not start wallet funding. Please try again.")
    } finally {
      fundingLock.current = false
      setLoading(false)
    }
  }

  function toggleBalanceVisibility() {
    setBalanceVisible((v) => {
      const next = !v
      try { localStorage.setItem("zamoraxpay:show-balance", next ? "1" : "0") } catch {}
      return next
    })
  }

  // Copy-to-clipboard for the Bank Transfer panel fields, with a brief
  // "Copied" tick. Falls back to a plain text selection prompt when the
  // async clipboard API is unavailable (older browsers, some webviews).
  async function copyVaField(field: string, value: string) {
    try {
      await navigator.clipboard.writeText(value)
    } catch {
      try {
        const el = document.createElement("textarea")
        el.value = value
        document.body.appendChild(el)
        el.select()
        document.execCommand("copy")
        document.body.removeChild(el)
      } catch {
        return
      }
    }
    setCopiedField(field)
    setTimeout(() => setCopiedField((current) => (current === field ? null : current)), 2000)
  }
  return (
    <PullToRefresh onRefresh={async () => { setRetryCount((c) => c + 1) }}>
    <div className="container max-w-md py-8">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-2xl font-heading font-bold text-secondary">Wallet</h1>
        <Link href="/refund" className="text-sm font-medium text-primary hover:underline">
          Refund →
        </Link>
      </div>

      {verifyStatus === "checking" && (
        <p className="mb-4 rounded-md bg-blue-50 dark:bg-blue-950/40 p-3 text-sm text-blue-700 dark:text-blue-300">
          Confirming your payment...
        </p>
      )}
      {verifyStatus === "success" && (
        <p className="mb-4 rounded-md bg-emerald-50 dark:bg-emerald-950/40 p-3 text-sm text-emerald-700 dark:text-emerald-300">
          Payment confirmed, your wallet has been credited.
        </p>
      )}
      {verifyStatus === "failed" && (
        <p className="mb-4 rounded-md bg-amber-50 dark:bg-amber-950/40 p-3 text-sm text-amber-800 dark:text-amber-200">
          We couldn&apos;t confirm this payment yet. If you were charged, it should reflect shortly,
          contact support if your balance doesn&apos;t update within a few minutes.
        </p>
      )}

      <div className="mb-6 overflow-hidden rounded-2xl bg-secondary p-6 text-white shadow-balance">
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-white/70">Current balance</p>
          <button type="button" onClick={toggleBalanceVisibility} className="rounded-lg p-1.5 text-white/70 hover:bg-card/10 hover:text-white" aria-label={balanceVisible ? "Hide wallet balance" : "Show wallet balance"}>
            {balanceVisible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        </div>
        <p className="mt-2 text-3xl font-heading font-bold tracking-tight" aria-live="polite">
          {balanceKobo === null ? <span className="block h-9 w-44 animate-pulse rounded-lg bg-card/15" /> : balanceVisible ? formatNaira(balanceKobo) : "₦••••••"}
        </p>
        <div className="mt-4 flex items-center gap-1.5 text-xs text-white/55"><ShieldCheck className="h-3.5 w-3.5" /> Balance protected by your account security.</div>
      </div>

      {balanceError && <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 p-3 text-sm text-amber-900 dark:text-amber-100"><span>{balanceError}</span><button type="button" onClick={() => void loadBalance()} className="font-semibold underline underline-offset-2">Retry balance</button></div>}

      {vaFunding && (
        <div className="mb-6 rounded-2xl border border-border bg-card p-5 shadow-sm" aria-live="polite">
          <div className="mb-3 flex items-center gap-2">
            <Landmark className="h-5 w-5 text-primary" />
            <h3 className="font-heading font-semibold text-secondary">Bank Transfer</h3>
          </div>
          <p className="mb-4 text-sm text-muted-foreground">
            Transfer any amount to this dedicated account any time. Your wallet is credited automatically
            the moment the transfer lands.
          </p>
          <div className="space-y-2">
            <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
              <div>
                <p className="text-xs text-muted-foreground">Bank</p>
                <p className="text-sm font-semibold text-secondary">{vaFunding.bankName || "Nomba"}</p>
              </div>
            </div>
            <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">Account number</p>
                <p className="truncate font-mono text-lg font-bold tracking-wide text-secondary">{vaFunding.accountNumber}</p>
              </div>
              <button
                type="button"
                onClick={() => void copyVaField("accountNumber", vaFunding.accountNumber)}
                className="ml-3 flex shrink-0 items-center gap-1 rounded-md bg-primary px-2.5 py-1.5 text-xs font-semibold text-primary-foreground"
                aria-label="Copy account number"
              >
                {copiedField === "accountNumber" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedField === "accountNumber" ? "Copied" : "Copy"}
              </button>
            </div>
            <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">Account name</p>
                <p className="truncate text-sm font-semibold text-secondary">{vaFunding.accountName || "ZamoraxPay Customer"}</p>
              </div>
              <button
                type="button"
                onClick={() => void copyVaField("accountName", vaFunding.accountName || "ZamoraxPay Customer")}
                className="ml-3 flex shrink-0 items-center gap-1 rounded-md bg-muted px-2.5 py-1.5 text-xs font-semibold text-secondary"
                aria-label="Copy account name"
              >
                {copiedField === "accountName" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedField === "accountName" ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
          <div className="mt-4 flex items-center gap-2 rounded-lg bg-blue-50 px-3 py-2 text-xs text-blue-700 dark:bg-blue-950/40 dark:text-blue-300">
            <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-blue-500" aria-hidden="true" />
            Waiting for your transfer. You can leave this page once it goes through, we will credit your
            wallet automatically.
          </div>
          <button
            type="button"
            onClick={() => setVaFunding(null)}
            className="mt-3 w-full rounded-xl border border-border py-2.5 text-sm font-semibold text-secondary hover:bg-muted dark:text-foreground"
          >
            Done
          </button>
        </div>
      )}

      <h2 className="mb-3 font-heading font-semibold text-secondary">Fund your wallet</h2>

      {error && <p className="mb-4 rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
      {providersError && <p className="mb-4 rounded-md bg-amber-50 dark:bg-amber-950/40 p-3 text-sm text-amber-800 dark:text-amber-200">{providersError}</p>}

      {providerOptions.length > 0 && (
        <div className="mb-4">
          <p className="mb-2 text-sm font-medium text-secondary dark:text-foreground">Payment method</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {providerOptions.map((option) => (
              <button
                key={option.providerKey}
                type="button"
                onClick={() => setSelectedProvider(option.providerKey)}
                aria-pressed={selectedProvider === option.providerKey}
                className={`rounded-md border px-3 py-2 text-left text-sm font-medium transition-colors ${
                  selectedProvider === option.providerKey
                    ? "border-primary bg-primary/5 text-primary"
                    : "border-border text-secondary hover:border-primary/50 dark:text-foreground"
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="mb-3 grid grid-cols-4 gap-2">
        {QUICK_AMOUNTS.map((kobo) => (
          <button
            key={kobo}
            onClick={() => setAmount((kobo / 100).toString())}
            className="rounded-md border border-border py-2 text-sm font-medium hover:border-primary hover:text-primary"
          >
            ₦{(kobo / 100).toLocaleString()}
          </button>
        ))}
      </div>

      <input
        type="number"
        min="100"
        step="1"
        inputMode="decimal"
        value={amount}
        onChange={(e) => setAmount(e.target.value)}
        placeholder="Enter amount (minimum ₦100)"
        aria-label="Wallet funding amount in naira"
        className="mb-4 w-full rounded-md border border-border px-3 py-2 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
      />

      <button
        onClick={() => setConfirmFund(true)}
        disabled={loading || !amount}
        className="w-full rounded-xl bg-primary py-2.5 text-sm font-semibold text-primary-foreground shadow-sm disabled:opacity-50"
      >
        {loading ? "Redirecting to payment..." : "Fund wallet"}
      </button>

      {confirmFund && (
        <FundConfirmDialog
          amountKobo={Math.round(parseFloat(amount || "0") * 100)}
          loading={loading}
          onCancel={() => setConfirmFund(false)}
          onConfirm={() => { setConfirmFund(false); void handleFund() }}
        />
      )}
    </div>
    </PullToRefresh>
  )
}
