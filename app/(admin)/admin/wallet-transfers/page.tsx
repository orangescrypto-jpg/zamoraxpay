// app/(admin)/admin/wallet-transfers/page.tsx
// Admin wallet transfers: list with search (transfer id, phone or user id)
// and status filter, plus the one money action: Reverse (admin only,
// requireAdmin on the route; the button is hidden for moderators here).
"use client"

import { useCallback, useEffect, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira, formatDate, cn } from "@/lib/utils"

interface TransferRow {
  id: string
  sender_user_id: string
  recipient_user_id: string
  sender_phone: string
  recipient_phone: string
  sender_name: string | null
  recipient_name: string | null
  amount_kobo: number
  fee_kobo: number
  net_amount_kobo: number
  note: string | null
  status: string
  reversal_reason: string | null
  created_at: string
}

export default function AdminWalletTransfersPage() {
  const [role, setRole] = useState<string | null>(null)
  const [search, setSearch] = useState("")
  const [status, setStatus] = useState("")
  const [rows, setRows] = useState<TransferRow[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [offset, setOffset] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [reversing, setReversing] = useState<string | null>(null)
  const [reasons, setReasons] = useState<Record<string, string>>({})

  const canAct = role === "admin" || role === "super_admin"
  const PAGE = 50

  const getAuthHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }, [])

  useEffect(() => {
    getAuthHeader().then(async (headers) => {
      const res = await fetch("/api/admin/me", { headers })
      if (res.ok) {
        const data = await res.json().catch(() => ({}))
        setRole(data.role ?? null)
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const load = useCallback(async (nextOffset = 0) => {
    setLoading(true)
    setError(null)
    try {
      const headers = await getAuthHeader()
      const params = new URLSearchParams({ limit: String(PAGE), offset: String(nextOffset) })
      if (search.trim()) params.set("search", search.trim())
      if (status) params.set("status", status)
      const res = await fetch(`/api/admin/wallet-transfers?${params}`, { headers })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not load transfers.")
      setRows(nextOffset === 0 ? data.transfers ?? [] : [...rows, ...(data.transfers ?? [])])
      setHasMore(Boolean(data.hasMore))
      setOffset(nextOffset)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load transfers.")
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, status])

  useEffect(() => { load(0) }, [load])

  async function reverse(transferId: string) {
    if (reversing) return
    setReversing(transferId)
    setNotice(null)
    try {
      const headers = { "Content-Type": "application/json", ...(await getAuthHeader()) }
      const res = await fetch(`/api/admin/wallet-transfers/${transferId}/reverse`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reason: reasons[transferId] ?? "" }),
      })
      const data = await res.json().catch(() => ({}))
      setNotice(data.message ?? (res.ok ? "Reversed." : (data.error ?? "Reversal failed.")))
      if (res.ok) await load(0)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Reversal failed.")
    } finally {
      setReversing(null)
    }
  }

  return (
    <div className="p-4 sm:p-6">
      <h1 className="mb-2 text-xl font-heading font-bold sm:mb-3 sm:text-2xl">Wallet Transfers</h1>
      <p className="mb-4 text-sm text-muted-foreground">
        Money sent between accounts by phone number. Reversal debits the recipient and refunds the sender; it is the only way transferred money is ever reversed.
      </p>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search transfer id, phone or user id"
          className="min-w-[220px] flex-1 rounded-md border border-border bg-white px-3 py-1.5 text-sm"
        />
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-md border border-border bg-white px-3 py-1.5 text-sm">
          <option value="">All statuses</option>
          <option value="completed">Completed</option>
          <option value="reversed">Reversed</option>
        </select>
      </div>

      {notice && <div className="mb-4 rounded-lg border border-border bg-muted/40 p-3 text-sm">{notice}</div>}
      {error && <div role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error} <button type="button" onClick={() => load(offset)} className="ml-2 font-semibold underline">Try again</button></div>}

      {loading && rows.length === 0 ? (
        <div className="space-y-3">{[1, 2, 3].map((i) => <div key={i} className="h-16 animate-pulse rounded-lg bg-muted" />)}</div>
      ) : rows.length === 0 ? (
        <div className="rounded-lg border border-border px-4 py-8 text-center text-muted-foreground">No transfers found.</div>
      ) : (
        <>
          <div className="space-y-3">
            {rows.map((t) => (
              <div key={t.id} className="rounded-lg border border-border bg-white p-4 text-sm dark:bg-card">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium">
                      {t.sender_name ?? t.sender_user_id.slice(0, 8)} ({t.sender_phone}) → {t.recipient_name ?? t.recipient_user_id.slice(0, 8)} ({t.recipient_phone})
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Sent {formatDate(t.created_at)} · sender debited {formatNaira(t.amount_kobo)}
                      {t.fee_kobo > 0 ? ` (fee ${formatNaira(t.fee_kobo)})` : ""} · recipient received {formatNaira(t.net_amount_kobo)}
                    </p>
                    {t.note && <p className="mt-1 text-xs italic text-muted-foreground">Note: {t.note}</p>}
                    {t.reversal_reason && <p className="mt-1 text-xs text-destructive">Reversal reason: {t.reversal_reason}</p>}
                  </div>
                  <span className={cn(
                    "shrink-0 rounded-full px-2 py-0.5 text-xs font-medium",
                    t.status === "completed" ? "bg-accent/10 text-accent" : "bg-primary/10 text-primary",
                  )}>{t.status}</span>
                </div>
                {canAct && t.status === "completed" && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <input
                      value={reasons[t.id] ?? ""}
                      onChange={(e) => setReasons((prev) => ({ ...prev, [t.id]: e.target.value }))}
                      placeholder="Reason (required)"
                      className="min-w-[180px] flex-1 rounded-md border border-border px-2 py-1 text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => reverse(t.id)}
                      disabled={reversing === t.id || !(reasons[t.id] ?? "").trim()}
                      className="rounded-md border border-destructive/40 px-3 py-1 text-xs font-medium text-destructive disabled:opacity-50"
                    >
                      {reversing === t.id ? "Reversing..." : "Reverse"}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="mt-4 flex justify-center gap-2">
            {offset > 0 && (
              <button type="button" onClick={() => load(Math.max(0, offset - PAGE))} className="rounded-md border border-border px-3 py-1.5 text-sm font-medium">
                Newer
              </button>
            )}
            {hasMore && (
              <button type="button" onClick={() => load(offset + PAGE)} className="rounded-md border border-border px-3 py-1.5 text-sm font-medium">
                Older
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
