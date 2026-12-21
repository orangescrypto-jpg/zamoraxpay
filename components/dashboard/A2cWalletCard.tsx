// src/components/dashboard/A2cWalletCard.tsx
// The Airtime-to-Cash balance card: shows the user's A2C pool (its own
// withdrawable bucket, separate from the main wallet balance) and the
// two things they can do with it:
//   - "Transfer to wallet": instant internal move into the main
//     spendable balance (no admin step; PIN-gated).
//   - "Withdraw": the same request -> admin review -> mark-paid cash-out
//     flow as the funded-wallet refund, drawn from the A2C pool.
// Rendered on /dashboard/services/airtime-to-cash and /wallet so the
// balance and both actions are visible from either page.
"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { NIGERIAN_BANKS } from "@/constants/nigerianBanks"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { ResultBanner } from "@/components/ui/result-banner"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { ArrowRightLeft, Banknote } from "lucide-react"

interface FundingSource {
  id: string
  account_number: string
  account_name: string | null
  bank_name: string | null
  bank_code: string | null
}

interface A2cWithdrawalRow {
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

export default function A2cWalletCard({ compact = false }: { compact?: boolean }) {
  const [a2cBalanceKobo, setA2cBalanceKobo] = useState<number | null>(null)
  const [feeKobo, setFeeKobo] = useState<number | null>(null)
  const [minAmountKobo, setMinAmountKobo] = useState<number | null>(null)
  const [mainBalanceKobo, setMainBalanceKobo] = useState<number | null>(null)
  const [history, setHistory] = useState<A2cWithdrawalRow[]>([])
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
      const [a2cRes, sourcesRes, statusRes] = await Promise.all([
        fetch("/api/wallet/withdraw/a2c", { headers }),
        fetch("/api/wallet/funding-sources", { headers }),
        fetch("/api/withdrawal-status"),
      ])
      const a2cData = await a2cRes.json()
      const sourcesData = await sourcesRes.json()
      const statusData = await statusRes.json().catch(() => ({}))

      setA2cBalanceKobo(a2cData.a2cBalanceKobo ?? 0)
      setFeeKobo(typeof a2cData.feeKobo === "number" ? a2cData.feeKobo : null)
      setMinAmountKobo(typeof a2cData.minAmountKobo === "number" ? a2cData.minAmountKobo : null)
      setHistory(a2cData.withdrawals ?? [])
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
      setLoadError("Could not load your Airtime-to-Cash balance. Check your connection and try again.")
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
      const res = await fetch("/api/wallet/a2c-transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ amountKobo: Math.round(parseFloat(amount || "0") * 100), transactionPin: pin }),
      })
      const data = await res.json()
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "" })
      if (data.success) {
        if (typeof data.newBalanceKobo === "number") setMainBalanceKobo(data.newBalanceKobo)
        if (typeof data.newA2cKobo === "number") setA2cBalanceKobo(data.newA2cKobo)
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
      setResult({ success: false, message: `You can only withdraw up to ${formatNaira(a2cBalanceKobo ?? 0)}` })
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
      const res = await fetch("/api/wallet/withdraw/a2c", {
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
  const aboveBalance = a2cBalanceKobo != null && amountKobo > 0 && amountKobo > a2cBalanceKobo
  const canSubmitWithdraw =
    !busy && !!selectedAccount && !!amount && amountKobo > 0 && !!pin && !belowMinimum && !aboveBalance
  const showActions = !compact && Boolean(a2cBalanceKobo && a2cBalanceKobo > 0) && mode === "idle"

  return (
    <section
      aria-label="Airtime-to-Cash balance"
      className="overflow-hidden rounded-2xl bg-gradient-to-br from-[#14532D] to-[#052E16] p-5 text-white shadow-[0_16px_36px_-18px_rgba(5,46,22,0.7)]"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-[13px] font-medium text-white/70">
          <Banknote className="h-4 w-4" />
          Airtime-to-Cash balance
        </div>
        <Link href="/dashboard/services/airtime-to-cash" className="text-xs font-semibold text-white/80 underline-offset-2 hover:underline">
          Convert airtime
        </Link>
      </div>
      <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums" aria-live="polite">
        {pageLoading && a2cBalanceKobo === null ? (
          <span className="inline-block h-8 w-36 animate-pulse rounded-lg bg-white/15" aria-label="Loading balance" />
        ) : (
          formatNaira(a2cBalanceKobo ?? 0)
        )}
      </p>
      <p className="mt-1 text-[11px] leading-4 text-white/55">
        Money from converted airtime. Withdraw it to your bank or transfer it to your main wallet.
      </p>

      {!compact && (
        <>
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
                className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-sm font-semibold text-[#052E16] transition hover:bg-emerald-50"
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
                  <Banknote className="h-4 w-4" />
                  Withdraw
                </button>
              )}
            </div>
          )}

          {mode === "transfer" && (
            <div className="mt-4 space-y-3 rounded-xl bg-white/10 p-3.5">
              <p className="text-xs text-white/70">
                Moves the amount into your main wallet instantly{mainBalanceKobo !== null ? ` (main wallet: ${formatNaira(mainBalanceKobo)})` : ""}. No admin approval needed.
              </p>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-white/80">Amount (₦)</label>
                    <input
                      type="number"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      inputMode="decimal"
                      className="w-full rounded-md border border-white/25 bg-white/10 px-3 py-2 text-sm text-white placeholder-white/40 outline-none focus:border-white/50"
                      placeholder={`Max ${formatNaira(a2cBalanceKobo ?? 0)}`}
                      aria-label="Transfer amount in naira"
                    />
                  </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-white/80">Transaction PIN</label>
                <PinKeypad value={pin} onChange={setPin} />
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={submitTransfer}
                  disabled={busy || !amount || !pin}
                  className="flex-1 rounded-lg bg-white py-2.5 text-sm font-semibold text-[#052E16] disabled:opacity-50"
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
              minAmountKobo != null && (a2cBalanceKobo ?? 0) < minAmountKobo ? (
                <p className="mt-4 rounded-xl bg-white/10 p-3 text-sm text-white/80">
                  Your Airtime-to-Cash balance ({formatNaira(a2cBalanceKobo ?? 0)}) is below the {formatNaira(minAmountKobo)}{" "}
                  minimum withdrawal. Convert more airtime to reach it, or transfer it to your main wallet to spend
                  anytime, no minimum.
                </p>
              ) : sources.length === 0 ? (
                <p className="mt-4 rounded-xl bg-white/10 p-3 text-sm text-white/80">
                  To withdraw your Airtime-to-Cash balance, you need a bank account on file. Add one by funding your
                  wallet from it at least once, then come back here.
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
                      max={a2cBalanceKobo != null ? a2cBalanceKobo / 100 : undefined}
                      className="w-full rounded-md border border-white/25 bg-white/10 px-3 py-2 text-sm text-white placeholder-white/40 outline-none focus:border-white/50"
                      aria-label="Withdrawal amount in naira"
                    />
                    <p className="mt-1 text-[11px] text-white/60">
                      Available to withdraw: up to {formatNaira(a2cBalanceKobo ?? 0)}
                      {minAmountKobo != null && minAmountKobo > 0 ? ` · Minimum ${formatNaira(minAmountKobo)}` : ""}
                    </p>
                    {belowMinimum && minAmountKobo != null && (
                      <p className="mt-1 text-[11px] text-red-200">Minimum amount is {formatNaira(minAmountKobo)}</p>
                    )}
                    {aboveBalance && (
                      <p className="mt-1 text-[11px] text-red-200">
                        You can only withdraw up to {formatNaira(a2cBalanceKobo ?? 0)}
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
                      className="flex-1 rounded-lg bg-white py-2.5 text-sm font-semibold text-[#052E16] disabled:opacity-50"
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
              <p className="mt-4 rounded-xl bg-white/10 p-3 text-sm text-white/80">
                Withdrawals are temporarily unavailable. You can still transfer your Airtime-to-Cash balance to your main wallet.
              </p>
            )
          )}

          {history.length > 0 && (
            <div className="mt-4 border-t border-white/15 pt-3">
              <p className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-white/55">Recent A2C withdrawals</p>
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
            title="Confirm Airtime-to-Cash withdrawal"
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
        </>
      )}
    </section>
  )
}
