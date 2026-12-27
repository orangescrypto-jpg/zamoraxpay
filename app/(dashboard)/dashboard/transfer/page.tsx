// app/(dashboard)/dashboard/transfer/page.tsx
// Wallet-to-wallet transfer: recipient phone -> masked name confirmation,
// amount + optional note, fee/net breakdown, PIN, done. Only funded-pool
// money can be sent (the server enforces it; the page shows the funded
// balance so the user knows why bonus money cannot be sent).
"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useAuth } from "@/hooks/useAuth"
import { useWalletBalance } from "@/hooks/useWalletBalance"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { normalizeNgPhone } from "@/lib/phoneNormalize"
import { PinKeypad } from "@/components/ui/pin-keypad"

interface LookupResult {
  found: boolean
  fullName?: string
  phoneMasked?: string
}

export default function TransferPage() {
  const { user } = useAuth()
  const { balanceKobo, refresh: refreshBalance } = useWalletBalance()
  const [phone, setPhone] = useState("")
  const [lookup, setLookup] = useState<LookupResult | null>(null)
  const [lookupError, setLookupError] = useState<string | null>(null)
  const [lookupLoading, setLookupLoading] = useState(false)
  const [amount, setAmount] = useState("")
  const [note, setNote] = useState("")
  const [config, setConfig] = useState<{ enabled: boolean; minKobo: number; maxKobo: number; dailyLimitKobo: number; feeKobo: number; cooldownHours: number } | null>(null)
  const [pin, setPin] = useState("")
  const [showPin, setShowPin] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<{ netAmountKobo: number; recipientName?: string | null } | null>(null)
  const lookupTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const authHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token ?? ""}` }
  }, [])

  // The flat transfer config (min/max/daily limit/fee) drives the summary
  // breakdown and the Continue gate - the same values the server enforces.
  useEffect(() => {
    authHeader().then(async (headers) => {
      try {
        const res = await fetch("/api/wallet/transfer/config", { headers })
        const data = await res.json().catch(() => null)
        if (res.ok && data) setConfig(data)
      } catch {}
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Debounced recipient lookup: shows a masked name BEFORE anything is sent,
  // so "Confirm send to Ade***** O." is a real confirmation.
  useEffect(() => {
    if (lookupTimer.current) clearTimeout(lookupTimer.current)
    setLookup(null)
    setLookupError(null)
    const digits = phone.replace(/\D/g, "")
    if (digits.length < 10) return
    const handle = (lookupTimer.current = setTimeout(async () => {
      setLookupLoading(true)
      try {
        const headers = await authHeader()
        const res = await fetch(`/api/wallet/transfer/lookup?phone=${encodeURIComponent(normalizeNgPhone(phone))}`, { headers })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          setLookupError(data.error ?? "Could not look up that number.")
        } else if (data.found) {
          setLookup({ found: true, fullName: data.fullName, phoneMasked: data.phoneMasked })
        } else {
          setLookup({ found: false })
        }
      } catch {
        setLookupError("Could not look up that number. Check your connection.")
      } finally {
        setLookupLoading(false)
      }
    }, 500))
    return () => { if (handle) clearTimeout(handle) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone])

  async function submit() {
    if (loading) return
    setLoading(true)
    setError(null)
    try {
      const headers = await authHeader()
      const res = await fetch("/api/wallet/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          recipientPhone: normalizeNgPhone(phone),
          amountKobo: Math.round(parseFloat(amount) * 100),
          transactionPin: pin,
          note: note.trim() || undefined,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.success) {
        throw new Error(data.message ?? data.error ?? "Transfer failed.")
      }
      setSuccess({ netAmountKobo: data.netAmountKobo ?? 0, recipientName: data.recipientName })
      setPhone("")
      setAmount("")
      setNote("")
      setPin("")
      setShowPin(false)
      void refreshBalance()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Transfer failed.")
    } finally {
      setLoading(false)
    }
  }

  const amountKobo = Math.round(parseFloat(amount) * 100)
  const feeKobo = config?.feeKobo ?? 0
  const netKobo = amountKobo > 0 ? Math.max(0, amountKobo - feeKobo) : 0
  const canContinue =
    lookup?.found &&
    amountKobo > 0 &&
    amountKobo <= balanceKobo &&
    amountKobo >= (config?.minKobo ?? 0) &&
    amountKobo <= (config?.maxKobo ?? Number.MAX_SAFE_INTEGER) &&
    config?.enabled !== false

  if (success) {
    return (
      <div className="container max-w-md py-8">
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-5 text-center dark:border-emerald-900/60 dark:bg-emerald-950/40">
          <p className="text-3xl">✅</p>
          <h1 className="mt-2 text-xl font-heading font-bold text-secondary-text">Transfer sent</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {formatNaira(success.netAmountKobo)} has been added to {success.recipientName ? `${success.recipientName}'s` : "the recipient's"} wallet. They can spend it right away.
          </p>
          <div className="mt-5 grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setSuccess(null)} className="rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground">Send another</button>
            <Link href="/history" className="rounded-md border border-border py-2.5 text-center text-sm font-medium">Go to history</Link>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="container max-w-md py-8">
      <h1 className="mb-2 text-2xl font-heading font-bold text-secondary-text">Send to a Friend</h1>
      <p className="mb-6 text-sm text-muted-foreground">Send money from your wallet to another ZamoraxPay account by phone number. Money received this way can be spent on any service but never withdrawn.</p>

      {error && <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">{error}</div>}

      <div className="space-y-4">
        <div>
          <label className="mb-1 block text-sm font-medium text-secondary-text">Recipient phone number</label>
          <input
            type="tel"
            value={phone}
            onChange={(e) => setPhone(normalizeNgPhone(e.target.value))}
            placeholder="08012345678"
            className="w-full rounded-md border border-border px-3 py-2 text-sm"
          />
          {lookupLoading && <p className="mt-1 text-xs text-muted-foreground">Checking the number…</p>}
          {!lookupLoading && lookup?.found && (
            <div className="mt-2 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-100">
              Send to <span className="font-semibold">{lookup.fullName}</span> ({lookup.phoneMasked})
            </div>
          )}
          {!lookupLoading && lookup && !lookup.found && (
            <p className="mt-1 text-xs text-destructive">No ZamoraxPay account found for that number. Ask the recipient to check the number on their profile.</p>
          )}
          {lookupError && <p className="mt-1 text-xs text-destructive">{lookupError}</p>}
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary-text">Amount</label>
          <input
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))}
            placeholder="1000"
            className="w-full rounded-md border border-border px-3 py-2 text-sm"
          />
          {amountKobo > 0 && (
            <dl className="mt-2 space-y-1 rounded-md bg-muted/40 px-3 py-2 text-xs">
              <div className="flex justify-between"><dt className="text-muted-foreground">They receive</dt><dd className="font-medium">{formatNaira(netKobo)}</dd></div>
              <div className="flex justify-between"><dt className="text-muted-foreground">Transfer fee</dt><dd className="font-medium">{formatNaira(feeKobo)}</dd></div>
              <div className="flex justify-between border-t border-border pt-1"><dt className="text-muted-foreground">Total leaving your wallet</dt><dd className="font-semibold">{formatNaira(amountKobo)}</dd></div>
              <div className="flex justify-between"><dt className="text-muted-foreground">Your funded balance</dt><dd className="font-medium">{formatNaira(balanceKobo)}</dd></div>
            </dl>
          )}
          <p className="mt-1 text-xs text-muted-foreground">Only money you funded can be sent. Bonuses, cashback and received transfers are spend-only.</p>
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary-text">Note (optional)</label>
          <input
            value={note}
            onChange={(e) => setNote(e.target.value.slice(0, 140))}
            placeholder="Lunch money"
            className="w-full rounded-md border border-border px-3 py-2 text-sm"
          />
        </div>

        {!showPin ? (
          <button type="button" disabled={!canContinue} onClick={() => setShowPin(true)}
            className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
            Continue
          </button>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              Send {formatNaira(amountKobo)} to {lookup?.fullName ?? "this account"}? Enter your PIN to confirm.
            </p>
            {user && !user.hasTransactionPin ? (
              <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                You need to set a transaction PIN first.{" "}
                <Link href="/settings" className="font-medium underline">Set your PIN in Settings</Link>
              </div>
            ) : (
              <>
                <PinKeypad value={pin} onChange={setPin} disabled={loading} />
                <button type="button" disabled={loading || pin.length < 4} onClick={submit}
                  className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
                  {loading ? "Sending..." : "Send money"}
                </button>
              </>
            )}
          </>
        )}
      </div>
    </div>
  )
}
