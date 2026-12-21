// app/(dashboard)/refund/page.tsx
"use client"

import { useCallback, useEffect, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira, formatDate } from "@/lib/utils"
import { NIGERIAN_BANKS } from "@/constants/nigerianBanks"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { ResultBanner } from "@/components/ui/result-banner"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"

interface FundingSource {
  id: string
  account_number: string
  account_name: string | null
  bank_name: string | null
  bank_code: string | null
}

interface WithdrawalRow {
  id: string
  amount_kobo: number
  net_amount_kobo: number
  status: string
  bank_name: string
  account_number: string
  created_at: string
  rejection_reason: string | null
}

type Pool = "funded" | "rewards" | "a2c"

const POOLS: {
  key: Pool
  label: string
  endpoint: string
  balanceField: string
  blurb: string
  transferEndpoint: string | null
  newBalanceField: string | null
}[] = [
  {
    key: "funded",
    label: "Refund",
    endpoint: "/api/wallet/withdraw",
    balanceField: "withdrawableBalanceKobo",
    blurb: "Deposited funds only. Cashback and referral bonus can't be refunded here, they can only be used for purchases.",
    // Already part of the main wallet balance, so there is nothing to
    // transfer here, it is already spendable on purchases.
    transferEndpoint: null,
    newBalanceField: null,
  },
  {
    key: "rewards",
    label: "Rewards",
    endpoint: "/api/wallet/withdraw/rewards",
    balanceField: "rewardsBalanceKobo",
    blurb: "Claimed cashback, referral bonus, and daily check in rewards you've claimed to your wallet.",
    transferEndpoint: "/api/wallet/rewards-transfer",
    newBalanceField: "newRewardsKobo",
  },
  {
    key: "a2c",
    label: "Airtime to Cash",
    endpoint: "/api/wallet/withdraw/a2c",
    balanceField: "a2cBalanceKobo",
    blurb: "Money converted from airtime through Airtime to Cash.",
    transferEndpoint: "/api/wallet/a2c-transfer",
    newBalanceField: "newA2cKobo",
  },
]

export default function RefundPage() {
  const [pool, setPool] = useState<Pool>("funded")
  const [balanceKobo, setBalanceKobo] = useState<number | null>(null)
  const [minAmountKobo, setMinAmountKobo] = useState<number | null>(null)
  const [feeKobo, setFeeKobo] = useState<number | null>(null)
  // Refund (funded pool) only: admin-set monthly request cap. null means
  // unlimited or not yet loaded; other pools never populate these.
  const [monthlyLimit, setMonthlyLimit] = useState<number | null>(null)
  const [remainingThisMonth, setRemainingThisMonth] = useState<number | null>(null)
  const [history, setHistory] = useState<WithdrawalRow[]>([])
  const [sources, setSources] = useState<FundingSource[]>([])
  const [selectedAccount, setSelectedAccount] = useState("")
  const [manualBankCode, setManualBankCode] = useState("")
  const [amount, setAmount] = useState("")
  const [pin, setPin] = useState("")
  const [loading, setLoading] = useState(false)
  const [pageLoading, setPageLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)
  const [withdrawalEnabled, setWithdrawalEnabled] = useState(true)
  const [showTransferForm, setShowTransferForm] = useState(false)
  const [transferAmount, setTransferAmount] = useState("")
  const [transferPin, setTransferPin] = useState("")
  const [transferBusy, setTransferBusy] = useState(false)

  const activePool = POOLS.find((p) => p.key === pool) ?? POOLS[0]
  const selectedSource = sources.find((s) => s.id === selectedAccount)
  const needsManualBank = !!selectedSource && !selectedSource.bank_code
  const manualBank = NIGERIAN_BANKS.find((b) => b.code === manualBankCode)

  const amountKobo = amount ? Math.round(parseFloat(amount) * 100) : 0
  const belowMinimum = minAmountKobo != null && amountKobo > 0 && amountKobo < minAmountKobo
  const aboveBalance = balanceKobo != null && amountKobo > 0 && amountKobo > balanceKobo
  // Refund (funded pool) only: admin-set monthly request cap reached.
  const monthlyLimitReached = pool === "funded" && remainingThisMonth === 0
  const canSubmit =
    !loading &&
    !!selectedAccount &&
    !!amount &&
    amountKobo > 0 &&
    !!pin &&
    !belowMinimum &&
    !aboveBalance &&
    !monthlyLimitReached &&
    (!needsManualBank || !!manualBankCode)

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  const load = useCallback(async () => {
    setPageLoading(true)
    setLoadError(null)
    setResult(null)
    try {
      const headers = await getAuthHeader()
      const current = POOLS.find((p) => p.key === pool) ?? POOLS[0]
      const [poolRes, sourcesRes, statusRes] = await Promise.all([
        fetch(current.endpoint, { headers }),
        fetch("/api/wallet/funding-sources", { headers }),
        fetch("/api/withdrawal-status"),
      ])
      const poolData = await poolRes.json()
      const sourcesData = await sourcesRes.json()
      const statusData = await statusRes.json()

      setBalanceKobo(poolData[current.balanceField] ?? 0)
      setMinAmountKobo(typeof poolData.minAmountKobo === "number" ? poolData.minAmountKobo : null)
      setFeeKobo(typeof poolData.feeKobo === "number" ? poolData.feeKobo : null)
      // Only the 'funded' (Refund) endpoint returns these - other pools are uncapped.
      setMonthlyLimit(typeof poolData.monthlyLimit === "number" ? poolData.monthlyLimit : null)
      setRemainingThisMonth(
        typeof poolData.remainingThisMonth === "number" || poolData.remainingThisMonth === null
          ? poolData.remainingThisMonth
          : null,
      )
      setHistory(poolData.withdrawals ?? [])
      setSources(sourcesData.sources ?? [])
      setWithdrawalEnabled(statusData.enabled ?? true)
      if (sourcesData.sources?.length === 1) setSelectedAccount(sourcesData.sources[0].id)
    } catch {
      setLoadError("Could not load your withdrawal details. Check your connection and try again.")
    } finally {
      setPageLoading(false)
    }
  }, [pool])

  useEffect(() => {
    load()
  }, [load])

  async function submitTransfer() {
    if (!activePool.transferEndpoint) return
    setTransferBusy(true)
    setResult(null)
    try {
      const headers = await getAuthHeader()
      const res = await fetch(activePool.transferEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          amountKobo: Math.round(parseFloat(transferAmount || "0") * 100),
          transactionPin: transferPin,
        }),
      })
      const data = await res.json()
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "" })
      if (data.success) {
        setTransferAmount("")
        setTransferPin("")
        setShowTransferForm(false)
        load()
      }
    } catch (err) {
      setResult({ success: false, message: err instanceof Error ? err.message : "Transfer failed" })
    } finally {
      setTransferBusy(false)
    }
  }

  function switchPool(next: Pool) {
    if (next === pool) return
    setPool(next)
    setAmount("")
    setPin("")
    setBalanceKobo(null)
    setMinAmountKobo(null)
    setFeeKobo(null)
    setMonthlyLimit(null)
    setRemainingThisMonth(null)
    setShowTransferForm(false)
    setTransferAmount("")
    setTransferPin("")
    setHistory([])
    setResult(null)
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setResult(null)

    if (!selectedSource) {
      setResult({ success: false, message: "Please select an account you've funded from before" })
      return
    }
    if (needsManualBank && !manualBankCode) {
      setResult({ success: false, message: "Please confirm your bank before continuing" })
      return
    }
    if (belowMinimum && minAmountKobo != null) {
      setResult({ success: false, message: `Minimum amount is ${formatNaira(minAmountKobo)}` })
      return
    }
    if (aboveBalance) {
      setResult({ success: false, message: `You can only withdraw up to ${formatNaira(balanceKobo ?? 0)}` })
      return
    }
    if (monthlyLimitReached) {
      setResult({
        success: false,
        message: `You've reached your refund withdrawal limit of ${monthlyLimit} request${monthlyLimit === 1 ? "" : "s"} this month. You can request again next month.`,
      })
      return
    }

    setReviewOpen(true)
  }

  async function confirmRefundReview() {
    if (!selectedSource) return

    // The account name and bank name must always reach the server, even
    // when the funding source itself doesn't carry a confirmed bank name
    // (that's exactly why "Confirm your bank" appears), so fall back to
    // the manually selected bank's name and the account name on file.
    const resolvedBankName = selectedSource.bank_name || manualBank?.name || ""
    const resolvedAccountName = selectedSource.account_name || ""

    if (!resolvedBankName || !resolvedAccountName) {
      setResult({
        success: false,
        message: !resolvedBankName
          ? "Please confirm your bank before continuing"
          : "We don't have a name on file for this account. Please contact support.",
      })
      return
    }

    setLoading(true)
    setReviewOpen(false)
    const headers = await getAuthHeader()
    const res = await fetch(activePool.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        amountKobo,
        bankName: resolvedBankName,
        accountNumber: selectedSource.account_number,
        accountName: resolvedAccountName,
        bankCode: selectedSource.bank_code || manualBankCode || undefined,
        transactionPin: pin,
      }),
    })
    const data = await res.json()
    setLoading(false)
    setResult({ success: res.ok && data.success, message: data.message ?? data.error })

    if (res.ok && data.success) {
      setAmount("")
      setPin("")
      load()
    }
  }

  return (
    <div className="container max-w-md py-8">
      <h1 className="mb-6 text-2xl font-heading font-bold text-secondary-text">Withdraw</h1>

      <div className="mb-6 grid grid-cols-3 gap-2 rounded-lg border border-border p-1">
        {POOLS.map((p) => (
          <button
            key={p.key}
            type="button"
            onClick={() => switchPool(p.key)}
            className={`rounded-md px-2 py-2 text-xs font-medium transition-colors sm:text-sm ${
              pool === p.key
                ? "bg-primary text-primary-foreground"
                : "text-secondary-text hover:bg-muted"
            }`}
          >
            {p.label}
          </button>
        ))}
      </div>

      <div className="mb-6 rounded-lg bg-secondary p-6 text-white">
        <p className="text-sm text-white/70">{activePool.label} balance</p>
        <p className="mt-1 text-3xl font-heading font-bold" aria-busy={pageLoading}>
          {pageLoading && balanceKobo === null ? (
            <span className="inline-block h-9 w-36 animate-pulse rounded bg-white/20" aria-label="Loading balance" />
          ) : (
            formatNaira(balanceKobo ?? 0)
          )}
        </p>
        <p className="mt-2 text-xs text-white/50">{activePool.blurb}</p>
        <p className="mt-2 text-xs text-white/60">
          Available to withdraw: up to {formatNaira(balanceKobo ?? 0)}
        </p>
        {minAmountKobo != null && minAmountKobo > 0 && (
          <p className="mt-2 text-xs text-white/60">Minimum withdrawal: {formatNaira(minAmountKobo)}</p>
        )}
        {feeKobo != null && feeKobo > 0 && (
          <p className="mt-2 text-xs text-white/60">
            Withdrawal charge: {formatNaira(feeKobo)}. This charge is set by the admin and may change.
          </p>
        )}
        {pool === "funded" && monthlyLimit != null && monthlyLimit > 0 && (
          <p className={`mt-2 text-xs ${monthlyLimitReached ? "text-red-300" : "text-white/60"}`}>
            {monthlyLimitReached
              ? `You've used all ${monthlyLimit} refund withdrawal requests for this month. Try again next month.`
              : `Refund requests left this month: ${remainingThisMonth ?? monthlyLimit} of ${monthlyLimit}`}
          </p>
        )}
        {activePool.transferEndpoint && !showTransferForm && (
          <button
            type="button"
            onClick={() => { setShowTransferForm(true); setResult(null) }}
            disabled={!balanceKobo}
            className="mt-3 rounded-md border border-white/25 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-white/20 disabled:opacity-40"
          >
            Transfer to main wallet
          </button>
        )}
      </div>

      {activePool.transferEndpoint && showTransferForm && (
        <div className="mb-6 space-y-3 rounded-lg border border-border p-4">
          <p className="text-sm text-secondary-text">
            Move this balance into your main wallet instantly so you can use it for purchases. No admin approval
            needed.
          </p>
          <div>
            <label className="mb-1 block text-sm font-medium text-secondary-text">Amount in naira (₦)</label>
            <input
              type="number"
              inputMode="decimal"
              max={balanceKobo != null ? balanceKobo / 100 : undefined}
              placeholder={`Max ${formatNaira(balanceKobo ?? 0)}`}
              value={transferAmount}
              onChange={(e) => setTransferAmount(e.target.value)}
              className="w-full rounded-md border border-border px-3 py-2 text-sm"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Available to transfer: up to {formatNaira(balanceKobo ?? 0)}
            </p>
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium text-secondary-text">Transaction PIN</label>
            <PinKeypad value={transferPin} onChange={setTransferPin} />
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={submitTransfer}
              disabled={
                transferBusy ||
                !transferAmount ||
                !transferPin ||
                Math.round(parseFloat(transferAmount || "0") * 100) <= 0 ||
                (balanceKobo != null && Math.round(parseFloat(transferAmount || "0") * 100) > balanceKobo)
              }
              className="flex-1 rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {transferBusy ? "Transferring..." : "Transfer now"}
            </button>
            <button
              type="button"
              onClick={() => { setShowTransferForm(false); setTransferAmount(""); setTransferPin("") }}
              className="rounded-md border border-border px-3 py-2.5 text-sm font-medium text-secondary-text"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {loadError && (
        <div className="mb-6 rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive" role="alert">
          <p>{loadError}</p>
          <button type="button" onClick={load} className="mt-2 font-semibold underline underline-offset-2">
            Try again
          </button>
        </div>
      )}

      {pool === "funded" && (
        <div className="mb-6 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-100">
          <p className="font-medium">Wallet funding errors</p>
          <p className="mt-1">
            Deposits made to this platform are intended solely for airtime, data, and bill payments. If you fund your
            wallet by mistake, refunds can only be processed back to the originating bank account and may take up to
            48 hours to clear.
          </p>
        </div>
      )}

      {!withdrawalEnabled ? (
        <div className="mb-6 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-100">
          Withdrawals are temporarily unavailable. Please check back later.
        </div>
      ) : sources.length === 0 ? (
        <div className="mb-6 rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
          You need to fund your wallet at least once before you can request a withdrawal. Payouts can only go to a
          bank account you've previously funded from.
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="mb-8 space-y-4">
          {result && (
            <ResultBanner
              variant={result.success ? "success" : "error"}
              title={result.success ? "Request submitted" : "Withdrawal request failed"}
              message={result.message ?? ""}
              onDismiss={() => setResult(null)}
            />
          )}

          <div>
            <label className="mb-1 block text-sm font-medium text-secondary-text">Pay out to</label>
            <select
              value={selectedAccount}
              onChange={(e) => setSelectedAccount(e.target.value)}
              className="w-full rounded-md border border-border px-3 py-2 text-sm"
            >
              <option value="">Select an account</option>
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.bank_name ?? "Bank"} · {s.account_number} {s.account_name ? `(${s.account_name})` : ""}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-muted-foreground">
              Only accounts you've funded your wallet from before are eligible.
            </p>
          </div>

          {needsManualBank && (
            <div>
              <label className="mb-1 block text-sm font-medium text-secondary-text">Confirm your bank</label>
              <select
                required
                value={manualBankCode}
                onChange={(e) => setManualBankCode(e.target.value)}
                className="w-full rounded-md border border-border px-3 py-2 text-sm"
              >
                <option value="">Select your bank</option>
                {NIGERIAN_BANKS.map((b) => (
                  <option key={b.code} value={b.code}>{b.name}</option>
                ))}
              </select>
              <p className="mt-1 text-xs text-muted-foreground">
                We couldn't automatically detect your bank from your deposit, so please confirm it so we can pay
                you correctly.
              </p>
            </div>
          )}

          <div>
            <label className="mb-1 block text-sm font-medium text-secondary-text">Amount in naira (₦)</label>
            <input
              required
              type="number"
              inputMode="decimal"
              min={minAmountKobo != null ? minAmountKobo / 100 : undefined}
              max={balanceKobo != null ? balanceKobo / 100 : undefined}
              placeholder={minAmountKobo != null ? `Minimum ${formatNaira(minAmountKobo)}` : "Enter amount"}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="w-full rounded-md border border-border px-3 py-2 text-sm"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Available to withdraw: up to {formatNaira(balanceKobo ?? 0)}
            </p>
            {belowMinimum && minAmountKobo != null && (
              <p className="mt-1 text-xs text-destructive">
                Minimum amount is {formatNaira(minAmountKobo)}
              </p>
            )}
            {aboveBalance && (
              <p className="mt-1 text-xs text-destructive">
                You can only withdraw up to {formatNaira(balanceKobo ?? 0)}
              </p>
            )}
          </div>

          <div>
            <label className="mb-1 block text-sm font-medium text-secondary-text">Transaction PIN</label>
            <PinKeypad value={pin} onChange={setPin} />
          </div>

          <button
            type="submit"
            disabled={!canSubmit}
            className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {loading ? "Submitting..." : `Request ${activePool.label.toLowerCase()}`}
          </button>
        </form>
      )}

      <PurchaseReviewDialog
        open={reviewOpen}
        onCancel={() => setReviewOpen(false)}
        onConfirm={confirmRefundReview}
        title={`Confirm ${activePool.label.toLowerCase()} request`}
        description="Payouts can only go to an account you've funded from and may take up to 48 hours to clear."
        rows={[
          { label: "Pay out to", value: selectedSource ? `${selectedSource.bank_name || manualBank?.name || "Bank"} · ${selectedSource.account_number}` : "-" },
          { label: "Source", value: activePool.label },
          { label: "Amount", value: amount ? formatNaira(amountKobo) : "-" },
          { label: "Withdrawal charge", value: feeKobo != null ? formatNaira(feeKobo) : "-" },
          { label: "You will receive", value: amount ? formatNaira(Math.max(0, amountKobo - (feeKobo ?? 0))) : "-" },
          { label: "Arrival", value: "Up to 48 hours (bank processing)" },
        ]}
        confirmLabel={`Request ${activePool.label.toLowerCase()}`}
        loading={loading}
      />

      <h2 className="mb-3 font-heading font-semibold text-secondary-text">{activePool.label} history</h2>
      {history.length === 0 ? (
        <p className="text-sm text-muted-foreground">No {activePool.label.toLowerCase()} requests yet.</p>
      ) : (
        <div className="space-y-2">
          {history.map((w) => (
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
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
