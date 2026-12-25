// app/(dashboard)/savings/page.tsx
"use client"
// RETENTION FEATURE: Savings Vault UI. Users create named pots, lock
// wallet money into them (PIN-gated), and unlock it back when they're
// ready to spend. Vaulted money is an earmark for future purchases:
// unlocked money returns to the wallet as spend-only balance (not a
// withdrawable pool); see src/services/savingsVault.ts.
import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { Lock, Plus, Trash2, Unlock, Vault } from "lucide-react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { ResultBanner } from "@/components/ui/result-banner"

interface VaultRow {
  id: string
  name: string
  target_kobo: number
  balance_kobo: number
  locked_until: string | null
  created_at: string
}

const input = "w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground"

export default function SavingsPage() {
  const [vaults, setVaults] = useState<VaultRow[]>([])
  const [loading, setLoading] = useState(true)
  const [pageError, setPageError] = useState<string | null>(null)

  // Create form
  const [showCreate, setShowCreate] = useState(false)
  const [name, setName] = useState("")
  const [target, setTarget] = useState("")
  const [lockedUntil, setLockedUntil] = useState("")
  const [creating, setCreating] = useState(false)

  // Move-money dialog (lock/unlock); one dialog, mode-driven.
  const [moveMode, setMoveMode] = useState<null | { mode: "lock" | "unlock"; vault: VaultRow }>(null)
  const [moveAmount, setMoveAmount] = useState("")
  const [movePin, setMovePin] = useState("")
  const [moving, setMoving] = useState(false)

  const getAuthHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.access_token) throw new Error("Your session has expired. Sign in again.")
    return { Authorization: `Bearer ${session.access_token}` }
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setPageError(null)
    try {
      const headers = await getAuthHeader()
      const res = await fetch("/api/savings", { headers })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not load your vaults.")
      setVaults(Array.isArray(data.vaults) ? data.vaults : [])
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "Could not load your vaults.")
    } finally {
      setLoading(false)
    }
  }, [getAuthHeader])

  useEffect(() => {
    void load()
  }, [load])

  async function createVault(e: React.FormEvent) {
    e.preventDefault()
    if (creating) return
    setCreating(true)
    setPageError(null)
    try {
      const headers = { ...(await getAuthHeader()), "Content-Type": "application/json" }
      const res = await fetch("/api/savings", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: name.trim(),
          targetKobo: target ? Math.round(parseFloat(target) * 100) : 0,
          lockedUntil: lockedUntil || null,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not create the vault.")
      setName(""); setTarget(""); setLockedUntil(""); setShowCreate(false)
      void load()
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "Could not create the vault.")
    } finally {
      setCreating(false)
    }
  }

  async function submitMove() {
    if (!moveMode || moving) return
    const amountKobo = Math.round(parseFloat(moveAmount) * 100)
    if (!Number.isFinite(amountKobo) || amountKobo <= 0 || movePin.length !== 4) return
    setMoving(true)
    try {
      const headers = { ...(await getAuthHeader()), "Content-Type": "application/json" }
      const res = await fetch(`/api/savings/${encodeURIComponent(moveMode.vault.id)}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: moveMode.mode, amountKobo, transactionPin: movePin }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "The vault operation failed.")
      setMoveMode(null)
      setMoveAmount("")
      setMovePin("")
      void load()
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "The vault operation failed.")
    } finally {
      setMoving(false)
    }
  }

  async function removeVault(vault: VaultRow) {
    if (!window.confirm(`Delete the "${vault.name}" vault? Only an empty vault can be deleted.`)) return
    try {
      const headers = await getAuthHeader()
      const res = await fetch(`/api/savings/${encodeURIComponent(vault.id)}`, { method: "DELETE", headers })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not delete the vault.")
      void load()
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "Could not delete the vault.")
    }
  }

  const totalLocked = vaults.reduce((sum, v) => sum + (Number.isFinite(v.balance_kobo) ? v.balance_kobo : 0), 0)

  return (
    <div className="container max-w-2xl py-8">
      <div className="mb-6 flex items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-heading font-bold text-secondary"><Vault className="h-6 w-6 text-primary" /> Savings Vault</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Lock money away for the purchases you're saving for. Unlock anytime, it always comes back to your wallet.
          </p>
        </div>
        <button type="button" onClick={() => setShowCreate((v) => !v)} className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-primary px-3.5 py-2.5 text-sm font-semibold text-white hover:opacity-90">
          <Plus className="h-4 w-4" /> New vault
        </button>
      </div>

      {pageError && <div className="mb-4"><ResultBanner variant="error" title="Something went wrong" message={pageError} onDismiss={() => setPageError(null)} /></div>}

      {showCreate && (
        <form onSubmit={createVault} className="mb-6 grid grid-cols-1 gap-3 rounded-2xl border border-border bg-card p-4 shadow-sm sm:grid-cols-3">
          <label className="text-xs font-medium text-muted-foreground">Vault name *
            <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. December data" maxLength={40} className={`mt-1 ${input}`} />
          </label>
          <label className="text-xs font-medium text-muted-foreground">Target amount (₦, optional)
            <input type="number" min="0" value={target} onChange={(e) => setTarget(e.target.value)} placeholder="No target" className={`mt-1 ${input}`} />
          </label>
          <label className="text-xs font-medium text-muted-foreground">Unlock date (optional)
            <input type="date" value={lockedUntil} onChange={(e) => setLockedUntil(e.target.value)} className={`mt-1 ${input}`} />
          </label>
          <div className="sm:col-span-3">
            <button type="submit" disabled={creating || !name.trim()} className="min-h-10 rounded-xl bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-50">
              {creating ? "Creating…" : "Create vault"}
            </button>
          </div>
        </form>
      )}

      {!loading && vaults.length > 0 && (
        <div className="mb-5 rounded-2xl bg-[#0F1E4D] p-5 text-white shadow-[0_16px_34px_-18px_rgba(15,30,77,0.6)]">
          <p className="flex items-center gap-1.5 text-[12px] font-medium text-white/60"><Lock className="h-3.5 w-3.5" /> Total locked away</p>
          <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">{formatNaira(totalLocked)}</p>
          <p className="mt-1 text-[11px] text-white/55">Across {vaults.length} vault{vaults.length === 1 ? "" : "s"}. Unlock anytime to spend it.</p>
        </div>
      )}

      {loading ? (
        <div className="space-y-3">{[1, 2].map((i) => <div key={i} className="h-28 animate-pulse rounded-2xl bg-muted" />)}</div>
      ) : vaults.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border bg-card px-6 py-14 text-center">
          <Vault className="mx-auto h-9 w-9 text-muted-foreground/40" />
          <h2 className="mt-3 font-semibold text-secondary">No vaults yet</h2>
          <p className="mt-1 text-sm text-muted-foreground">Create one and start locking money aside for airtime, data and bills.</p>
          <button type="button" onClick={() => setShowCreate(true)} className="mt-4 inline-flex rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-white">Create your first vault</button>
        </div>
      ) : (
        <div className="space-y-3">
          {vaults.map((v) => {
            const targetKobo = Number.isFinite(v.target_kobo) ? v.target_kobo : 0
            const balanceKobo = Number.isFinite(v.balance_kobo) ? v.balance_kobo : 0
            const pct = targetKobo > 0 ? Math.min(100, Math.round((balanceKobo / targetKobo) * 100)) : null
            return (
              <div key={v.id} className="rounded-2xl border border-border bg-card p-4 shadow-sm sm:p-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-secondary">{v.name}</p>
                    {v.locked_until && <p className="mt-0.5 text-[11px] text-muted-foreground">Unlock date: {v.locked_until.slice(0, 10)} (unlock early anytime)</p>}
                  </div>
                  <p className="shrink-0 text-lg font-bold tabular-nums text-secondary">{formatNaira(balanceKobo)}</p>
                </div>
                {pct !== null && (
                  <div className="mt-3">
                    <div className="h-2 overflow-hidden rounded-full bg-muted">
                      <div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(3, pct)}%` }} />
                    </div>
                    <p className="mt-1 text-[11px] text-muted-foreground">{pct}% of your {formatNaira(targetKobo)} target</p>
                  </div>
                )}
                <div className="mt-4 flex flex-wrap gap-2">
                  <button type="button" onClick={() => { setMoveMode({ mode: "lock", vault: v }); setMoveAmount(""); setMovePin("") }} className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90">
                    <Lock className="h-3.5 w-3.5" /> Lock money
                  </button>
                  <button type="button" onClick={() => { setMoveMode({ mode: "unlock", vault: v }); setMoveAmount(""); setMovePin("") }} disabled={v.balance_kobo <= 0} className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3.5 py-2 text-xs font-semibold text-secondary hover:border-primary/40 hover:text-primary disabled:opacity-40">
                    <Unlock className="h-3.5 w-3.5" /> Unlock to wallet
                  </button>
                  {v.balance_kobo <= 0 && (
                    <button type="button" onClick={() => void removeVault(v)} className="inline-flex items-center gap-1.5 rounded-xl border border-border px-3 py-2 text-xs font-semibold text-destructive hover:bg-destructive/5">
                      <Trash2 className="h-3.5 w-3.5" /> Delete
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      <p className="mt-6 rounded-2xl border border-border bg-muted/30 p-4 text-xs leading-relaxed text-muted-foreground">
        Money in a vault is still yours and always unlockable, the vault just keeps it out of everyday impulse spending.
        Unlocked money returns to your wallet ready to spend on airtime, data and bills. It isn't part of the withdrawable
        rewards balance, and locking/unlocking requires your transaction PIN.
      </p>

      {/* Lock/unlock dialog */}
      {moveMode && (
        <div className="fixed inset-0 z-[180] flex items-end justify-center bg-slate-950/55 backdrop-blur-sm sm:items-center sm:p-4" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget && !moving) setMoveMode(null) }}>
          <section role="dialog" aria-modal="true" className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-t-3xl border border-border bg-card p-5 shadow-2xl sm:rounded-3xl sm:p-6">
            <h2 className="text-lg font-semibold text-secondary">
              {moveMode.mode === "lock" ? "Lock into" : "Unlock from"} “{moveMode.vault.name}”
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {moveMode.mode === "lock"
                ? "Move money from your wallet into this vault, so it's set aside for what you're saving for."
                : `Move money back to your wallet to spend it. Vault balance: ${formatNaira(moveMode.vault.balance_kobo)}`}
            </p>
            <label className="mt-4 block text-sm font-medium text-secondary">Amount (₦)</label>
            <input
              required
              type="number"
              min={100}
              value={moveAmount}
              onChange={(e) => setMoveAmount(e.target.value)}
              placeholder="1000"
              className="mt-1 w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
            />
            {moveMode.mode === "unlock" && moveAmount && Number(moveAmount) > moveMode.vault.balance_kobo / 100 && (
              <p className="mt-1 text-xs text-destructive">That's more than this vault holds ({formatNaira(moveMode.vault.balance_kobo)}).</p>
            )}
            <p className="mt-4 mb-2 text-sm font-medium text-secondary">Transaction PIN</p>
            <PinKeypad value={movePin} onChange={setMovePin} disabled={moving} />
            <div className="mt-5 grid grid-cols-2 gap-2">
              <button type="button" disabled={moving} onClick={() => setMoveMode(null)} className="min-h-11 rounded-xl border border-border px-4 py-2.5 text-sm font-semibold text-secondary hover:bg-muted disabled:opacity-50">Cancel</button>
              <button
                type="button"
                disabled={moving || !moveAmount || movePin.length !== 4}
                onClick={() => void submitMove()}
                className="min-h-11 rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
              >
                {moving ? "Processing…" : moveMode.mode === "lock" ? `Lock ${moveAmount ? formatNaira(Math.round(parseFloat(moveAmount) * 100)) : ""}` : `Unlock ${moveAmount ? formatNaira(Math.round(parseFloat(moveAmount) * 100)) : ""}`}
              </button>
            </div>
          </section>
        </div>
      )}

      <div className="mt-6 text-center">
        <Link href="/wallet" className="text-xs font-semibold text-primary hover:underline">Back to wallet</Link>
      </div>
    </div>
  )
}
