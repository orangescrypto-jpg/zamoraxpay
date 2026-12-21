// src/components/dashboard/RewardsWalletCard.tsx
// The Rewards balance card: claimed cashback + referral bonus + daily
// check-in rewards, combined into their own withdrawable pool (separate
// from the main wallet balance and from funded deposits). The user can
// cash it out through the same request -> admin review -> mark-paid
// flow as every other withdrawal, via requestRewardsWithdrawal.
// Rendered on /rewards under the claim cards.
"use client"

import { useCallback, useEffect, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { NIGERIAN_BANKS } from "@/constants/nigerianBanks"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { ResultBanner } from "@/components/ui/result-banner"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { ArrowRightLeft, Gift } from "lucide-react"

interface FundingSource {
  id: string
  account_number: string
  account_name: string | null
  bank_name: string | null
  bank_code: string | null
}

interface RewardsWithdrawalRow {
  id: string
  amount_kobo: number
  net_amount_kobo: number
  status: string
  bank_name: string
  account_number: string
  created_at: string
  rejection_reason: string | null
}

type Mode = "idle" | "transfer" | "withdraw"

export default function RewardsWalletCard() {
  const [rewardsBalanceKobo, setRewardsBalanceKobo] = useState<number | null>(null)
  const [mainBalanceKobo, setMainBalanceKobo] = useState<number | null>(null)
  const [feeKobo, setFeeKobo] = useState<number | null>(null)
  const [minAmountKobo, setMinAmountKobo] = useState<number | null>(null)
  const [history, setHistory] = useState<RewardsWithdrawalRow[]>([])
  const [sources, setSources] = useState<FundingSource[]>([])
  const [selectedAccount, setSelectedAccount] = useState("")
  const [manualBankCode, setManualBankCode] = useState("")
  const [withdrawalEnabled, setWithdrawalEnabled] = useState(true)
  const [mode, setMode] = useState<Mode>("idle")
  const [amount, setAmount] = useState("")
  const [pin, setPin] = useState("")
  const [busy, setBusy] = useState(false)
  const [pageLoading, setPageLoading] = useState(true)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.access_token) throw new Error("Your session has expired. Please sign in again.")
    return { Authorization: `Bearer ${session.access_token}` }
  }

  const load = useCallback(async () => {
    setLoadError(null)
    try {
      const headers = await getAuthHeader()
      const [rewardsRes, sourcesRes, statusRes] = await Promise.all([
        fetch("/api/wallet/withdraw/rewards", { headers }),
        fetch("/api/wallet/funding-sources", { headers }),
        fetch("/api/withdrawal-status"),
      ])
      const rewardsData = await rewardsRes.json()
      const sourcesData = await sourcesRes.json()
      const statusData = await statusRes.json().catch(() => ({}))

      setRewardsBalanceKobo(rewardsData.rewardsBalanceKobo ?? 0)
      setFeeKobo(typeof rewardsData.feeKobo === "number" ? rewardsData.feeKobo : null)
      setMinAmountKobo(typeof rewardsData.minAmountKobo === "number" ? rewardsData.minAmountKobo : null)
      setHistory(rewardsData.withdrawals ?? [])
      setSources(sourcesData.sources ?? [])
      setWithdrawalEnabled(statusData.enabled ?? true)
      if (sourcesData.sources?.length === 1) setSelectedAccount(sourcesData.sources[0].id)

      // The main balance is shown only as context after a transfer; the
      // wallet balance API is one tiny read.
      const balanceRes = await fetch("/api/wallet/balance", { headers })
      if (balanceRes.ok) {
        const balanceData = await balanceRes.json()
        if (typeof balanceData.balanceKobo === "number") setMainBalanceKobo(balanceData.balanceKobo)
      }
    } catch {
      setLoadError("Could not load your Rewards balance. Check your connection and try again.")
    } finally {
      setPageLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  function resetForm() {
    setAmount("")
    setPin("")
    setManualBankCode("")
    setMode("idle")
  }

  async function submitTransfer() {
    setBusy(true)
    setResult(null)
    try {
      const headers = await getAuthHeader()
      const res = await fetch("/api/wallet/rewards-transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ amountKobo: Math.round(parseFloat(amount || "0") * 100), transactionPin: pin }),
      })
      const data = await res.json()
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "" })
      if (data.success) {
        if (typeof data.newBalanceKobo === "number") setMainBalanceKobo(data.newBalanceKobo)
        if (typeof data.newRewardsKobo === "number") setRewardsBalanceKobo(data.newRewardsKobo)
        resetForm()
      }
    } catch (err) {
      setResult({ success: false, message: err instanceof Error ? err.message : "Transfer failed" })
    } finally {
      setBusy(false)
    }
  }

  function handleWithdrawSubmit(e: React.FormEvent) {
    e.preventDefault()
    setResult(null)
    if (!sources.find((s) => s.id === selectedAccount)) {
      setResult({ success: false, message: "Please select an account you've funded from before" })
      return
    }
    if (belowMinimum && minAmountKobo != null) {
      setResult({ success: false, message: `Minimum amount is ${formatNaira(minAmountKobo)}` })
      return
    }
    if (aboveBalance) {
      setResult({ success: false, message: `You can only withdraw up to ${formatNaira(rewardsBalanceKobo ?? 0)}` })
      return
    }
    setReviewOpen(true)
  }

  async function confirmWithdrawReview() {
    const source = sources.find((s) => s.id === selectedAccount)
    if (!source) return
    setBusy(true)
    setReviewOpen(false)
    try {
      const headers = await getAuthHeader()
      const res = await fetch("/api/wallet/withdraw/rewards", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          amountKobo: Math.round(parseFloat(amount || "0") * 100),
          bankName: source.bank_name ?? "",
          accountNumber: source.account_number,
          accountName: source.account_name ?? "",
          bankCode: source.bank_code ?? manualBankCode ?? undefined,
          transactionPin: pin,
        }),
      })
      const data = await res.json()
      setResult({ success: res.ok && data.success, message: data.message ?? data.error ?? "" })
      if (res.ok && data.success) resetForm()
      load()
    } catch (err) {
      setResult({ success: false, message: err instanceof Error ? err.message : "Withdrawal request failed" })
    } finally {
      setBusy(false)
    }
  }

  const amountKobo = Math.round(parseFloat(amount || "0") * 100)
  const belowMinimum = minAmountKobo != null && amountKobo > 0 && amountKobo < minAmountKobo
  const aboveBalance = rewardsBalanceKobo != null && amountKobo > 0 && amountKobo > rewardsBalanceKobo
  const canSubmitWithdraw =
    !busy && !!selectedAccount && !!amount && amountKobo > 0 && !!pin && !belowMinimum && !aboveBalance
  const showActions = Boolean(rewardsBalanceKobo && rewardsBalanceKobo > 0) && mode === "idle"

  return (
    <section
      aria-label="Rewards balance"
      className="overflow-hidden rounded-2xl bg-gradient-to-br from-indigo-700 to-violet-900 p-5 text-white shadow-[0_16px_36px_-18px_rgba(76,29,149,0.7)]"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-[13px] font-medium text-white/70">
          <Gift className="h-4 w-4" />
          Rewards balance
        </div>
      </div>
      <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums" aria-live="polite">
        {pageLoading && rewardsBalanceKobo === null ? (
          <span className="inline-block h-8 w-36 animate-pulse rounded-lg bg-white/15" aria-label="Loading balance" />
        ) : (
          formatNaira(rewardsBalanceKobo ?? 0)
        )}
      </p>
      <p className="mt-1 text-[11px] leading-4 text-white/55">
        Claimed cashback, referral bonuses, and check-in rewards. Withdraw this balance to your bank account as real cash.
      </p>

      {result && (
        <ResultBanner
          className="mt-4"
          variant={result.success ? "success" : "error"}
          message={result.message}
          onDismiss={() => setResult(null)}
        />
      )}
      {loadError && <p className="mt-4 rounded-lg bg-white/10 p-3 text-sm text-white/80">{loadError}</p>}

      {showActions && (
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => { setMode("transfer"); setResult(null) }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-sm font-semibold text-indigo-900 transition hover:bg-indigo-50"
          >
            <ArrowRightLeft className="h-4 w-4" />
            Transfer to wallet
          </button>
          {withdrawalEnabled && (
            <button
              type="button"
              onClick={() => { setMode("withdraw"); setResult(null) }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3.5 py-2 text-sm font-semibold text-white transition hover:bg-white/20"
            >
              <Gift className="h-4 w-4" />
              Withdraw
            </button>
          )}
        </div>
      )}
      {mode === "idle" && !withdrawalEnabled && (
        <p className="mt-3 text-xs text-white/60">
          Withdrawals are temporarily unavailable. You can still transfer your Rewards balance to your main wallet.
        </p>
      )}

      {mode === "transfer" && (
        <div className="mt-4 space-y-3 rounded-xl bg-white/10 p-3.5">
          <p className="text-xs text-white/70">
            Moves the amount into your main wallet instantly{mainBalanceKobo !== null ? ` (main wallet: ${formatNaira(mainBalanceKobo)})` : ""}, so you can use it for purchases. No admin approval needed.
          </p>
          <div>
            <label className="mb-1 block text-xs font-medium text-white/80">Amount (₦)</label>
            <input
              type="number"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              inputMode="decimal"
              max={rewardsBalanceKobo != null ? rewardsBalanceKobo / 100 : undefined}
              className="w-full rounded-md border border-white/25 bg-white/10 px-3 py-2 text-sm text-white placeholder-white/40 outline-none focus:border-white/50"
              placeholder={`Max ${formatNaira(rewardsBalanceKobo ?? 0)}`}
              aria-label="Transfer amount in naira"
            />
            <p className="mt-1 text-[11px] text-white/60">
              Available to transfer: up to {formatNaira(rewardsBalanceKobo ?? 0)}
            </p>
            {aboveBalance && (
              <p className="mt-1 text-[11px] text-red-200">
                You can only transfer up to {formatNaira(rewardsBalanceKobo ?? 0)}
              </p>
            )}
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-white/80">Transaction PIN</label>
            <PinKeypad value={pin} onChange={setPin} />
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={submitTransfer}
              disabled={busy || !amount || amountKobo <= 0 || aboveBalance || !pin}
              className="flex-1 rounded-lg bg-white py-2.5 text-sm font-semibold text-indigo-900 disabled:opacity-50"
            >
              {busy ? "Transferring..." : "Transfer now"}
            </button>
            <button type="button" onClick={resetForm} className="rounded-lg border border-white/25 px-3 py-2.5 text-sm font-medium text-white/80">
              Cancel
            </button>
          </div>
        </div>
      )}

      {mode === "withdraw" && (
        withdrawalEnabled ? (
          minAmountKobo != null && (rewardsBalanceKobo ?? 0) < minAmountKobo ? (
            <p className="mt-4 rounded-xl bg-white/10 p-3 text-sm text-white/80">
              Your Rewards balance ({formatNaira(rewardsBalanceKobo ?? 0)}) is below the {formatNaira(minAmountKobo)} minimum
              withdrawal. Keep earning cashback, referral bonuses, or check-in rewards to reach it, or transfer it to
              your main wallet to spend anytime, no minimum.
            </p>
          ) : sources.length === 0 ? (
            <p className="mt-4 rounded-xl bg-white/10 p-3 text-sm text-white/80">
              To withdraw your Rewards balance, you need a bank account on file. Add one by funding your wallet from
              it at least once, then come back here.
            </p>
          ) : (
            <form onSubmit={handleWithdrawSubmit} className="mt-4 space-y-3 rounded-xl bg-white/10 p-3.5">
              <div>
                <label className="mb-1 block text-xs font-medium text-white/80">Withdraw to</label>
                <select
                  value={selectedAccount}
                  onChange={(e) => setSelectedAccount(e.target.value)}
                  className="w-full rounded-md border border-white/25 bg-white/10 px-3 py-2 text-sm text-white outline-none [&>option]:text-secondary"
                >
                  <option value="">Select an account</option>
                  {sources.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.bank_name ?? "Bank"} · {s.account_number} {s.account_name ? `(${s.account_name})` : ""}
                    </option>
                  ))}
                </select>
              </div>
              {selectedAccount && !sources.find((s) => s.id === selectedAccount)?.bank_code && (
                <div>
                  <label className="mb-1 block text-xs font-medium text-white/80">Confirm your bank</label>
                  <select
                    required
                    value={manualBankCode}
                    onChange={(e) => setManualBankCode(e.target.value)}
                    className="w-full rounded-md border border-white/25 bg-white/10 px-3 py-2 text-sm text-white outline-none [&>option]:text-secondary"
                  >
                    <option value="">Select your bank</option>
                    {NIGERIAN_BANKS.map((b) => (
                      <option key={b.code} value={b.code}>{b.name}</option>
                    ))}
                  </select>
                  <p className="mt-1 text-[11px] text-white/60">
                    We couldn&apos;t automatically detect your bank from your deposit, so please confirm it so we can pay you correctly.
                  </p>
                </div>
              )}
              <div>
                <label className="mb-1 block text-xs font-medium text-white/80">Amount (₦)</label>
                <input
                  required
                  type="number"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  inputMode="decimal"
                  min={minAmountKobo != null ? minAmountKobo / 100 : undefined}
                  max={rewardsBalanceKobo != null ? rewardsBalanceKobo / 100 : undefined}
                  className="w-full rounded-md border border-white/25 bg-white/10 px-3 py-2 text-sm text-white placeholder-white/40 outline-none focus:border-white/50"
                  placeholder={`Max ${formatNaira(rewardsBalanceKobo ?? 0)}`}
                  aria-label="Withdrawal amount in naira"
                />
                <p className="mt-1 text-[11px] text-white/60">
                  Available to withdraw: up to {formatNaira(rewardsBalanceKobo ?? 0)}
                  {minAmountKobo != null && minAmountKobo > 0 ? ` · Minimum ${formatNaira(minAmountKobo)}` : ""}
                </p>
                {belowMinimum && minAmountKobo != null && (
                  <p className="mt-1 text-[11px] text-red-200">Minimum amount is {formatNaira(minAmountKobo)}</p>
                )}
                {aboveBalance && (
                  <p className="mt-1 text-[11px] text-red-200">
                    You can only withdraw up to {formatNaira(rewardsBalanceKobo ?? 0)}
                  </p>
                )}
              </div>
              {feeKobo != null && feeKobo > 0 && (
                <p className="text-[11px] text-white/60">
                  Withdrawal charge: {formatNaira(feeKobo)}. This charge is set by the admin and may change.
                </p>
              )}
              <div>
                <label className="mb-1 block text-xs font-medium text-white/80">Transaction PIN</label>
                <PinKeypad value={pin} onChange={setPin} />
              </div>
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={!canSubmitWithdraw}
                  className="flex-1 rounded-lg bg-white py-2.5 text-sm font-semibold text-indigo-900 disabled:opacity-50"
                >
                  {busy ? "Submitting..." : "Request withdrawal"}
                </button>
                <button type="button" onClick={resetForm} className="rounded-lg border border-white/25 px-3 py-2.5 text-sm font-medium text-white/80">
                  Cancel
                </button>
              </div>
            </form>
          )
        ) : (
          <p className="mt-4 rounded-xl bg-white/10 p-3 text-sm text-white/80">Withdrawals are temporarily unavailable.</p>
        )
      )}

      {history.length > 0 && (
        <div className="mt-4 border-t border-white/15 pt-3">
          <p className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-white/55">Recent rewards withdrawals</p>
          <div className="space-y-1.5">
            {history.slice(0, 3).map((w) => (
              <div key={w.id} className="flex items-center justify-between text-xs text-white/75">
                <span>{formatNaira(w.net_amount_kobo)} · {w.bank_name}</span>
                <span className="capitalize">{w.status}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <PurchaseReviewDialog
        open={reviewOpen}
        onCancel={() => setReviewOpen(false)}
        onConfirm={confirmWithdrawReview}
        title="Confirm rewards withdrawal"
        description="Payouts go to an account you've funded from and are reviewed by our team before the money is sent."
        rows={[
          { label: "Withdraw to", value: (() => {
            const s = sources.find((x) => x.id === selectedAccount)
            return s ? `${s.bank_name ?? "Bank"} · ${s.account_number}` : "-"
          })() },
          { label: "Amount", value: amountKobo ? formatNaira(amountKobo) : "-" },
          { label: "Withdrawal charge", value: feeKobo != null ? formatNaira(feeKobo) : "-" },
          { label: "You will receive", value: amountKobo ? formatNaira(Math.max(0, amountKobo - (feeKobo ?? 0))) : "-" },
          { label: "Arrival", value: "Up to 48 hours (bank processing)" },
        ]}
        confirmLabel="Request withdrawal"
        loading={busy}
      />
    </section>
  )
}
