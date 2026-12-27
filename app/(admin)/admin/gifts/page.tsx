// app/(admin)/admin/gifts/page.tsx
// Admin gift console: search by code, creator, redeemer or number; filters
// by type and status; batch shortcut; totals including money currently held
// in unredeemed gifts; cancel+refund and extend-expiry actions. Viewing is
// moderator-and-up; cancel/extend are admin-only (enforced server-side by
// the routes, reflected here by hiding the buttons for moderators).
"use client"

import { useCallback, useEffect, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira, formatDate, cn } from "@/lib/utils"

interface GiftRow {
  id: string
  code_hash: string
  type: string
  status: string
  amount_kobo: number
  base_amount_kobo: number
  network_or_biller: string | null
  plan_label: string | null
  quantity: number
  batch_id: string | null
  recipient_phone: string | null
  creator_name: string | null
  creator_phone: string | null
  redeemer_name: string | null
  redeemer_phone: string | null
  shared_max: number | null
  shared_used: number | null
  redeemed_at: string | null
  expires_at: string
  created_at: string
}

interface Totals {
  heldKobo: number
  activeCount: number
  redeemedCount: number
  expiredCount: number
  cancelledCount: number
  createdKobo: number
  refundedKobo: number
}

const TYPES = ["", "airtime", "data", "wallet_fund", "cable", "electricity", "exam_pin"]
const STATUSES = ["", "pending_payment", "active", "redeeming", "redeemed", "expired", "cancelled"]

export default function AdminGiftsPage() {
  const [role, setRole] = useState<string | null>(null)
  const [search, setSearch] = useState("")
  const [type, setType] = useState("")
  const [status, setStatus] = useState("")
  const [rows, setRows] = useState<GiftRow[]>([])
  const [totals, setTotals] = useState<Totals | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [extendDays, setExtendDays] = useState<Record<string, string>>({})

  const canAct = role === "admin" || role === "super_admin"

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

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const headers = await getAuthHeader()
      const params = new URLSearchParams({ withTotals: "1", limit: "100" })
      if (search.trim()) params.set("search", search.trim())
      if (type) params.set("type", type)
      if (status) params.set("status", status)
      const res = await fetch(`/api/admin/gifts?${params}`, { headers })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not load gifts.")
      setRows(data.gifts ?? [])
      setTotals(data.totals ?? null)
      setHasMore(Boolean(data.hasMore))
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load gifts.")
      setRows([])
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, type, status])

  useEffect(() => { load() }, [load])

  async function act(giftId: string, action: "cancel" | "extend") {
    setBusyId(giftId)
    setNotice(null)
    try {
      const headers = { "Content-Type": "application/json", ...(await getAuthHeader()) }
      const res = await fetch(`/api/admin/gifts/${giftId}/${action}`, {
        method: "POST",
        headers,
        body: JSON.stringify(action === "extend" ? { days: Number(extendDays[giftId] ?? 30) } : {}),
      })
      const data = await res.json().catch(() => ({}))
      setNotice(data.message ?? (res.ok ? "Done." : (data.error ?? "Action failed.")))
      if (res.ok) await load()
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Action failed.")
    } finally {
      setBusyId(null)
    }
  }

  function statusBadge(status: string) {
    return cn(
      "inline-block rounded-full px-2 py-0.5 text-xs font-medium",
      status === "active" && "bg-accent/10 text-accent",
      status === "redeemed" && "bg-primary/10 text-primary",
      status === "expired" && "bg-amber-500/10 text-amber-600",
      (status === "cancelled" || status === "pending_payment") && "bg-muted text-muted-foreground",
      status === "redeeming" && "bg-blue-500/10 text-blue-600",
    )
  }

  return (
    <div className="p-4 sm:p-6">
      <h1 className="mb-4 text-xl font-heading font-bold sm:mb-6 sm:text-2xl">Gift Services</h1>

      {totals && (
        <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-border bg-white p-3 dark:bg-card">
            <p className="text-xs text-muted-foreground">Money held in unredeemed gifts</p>
            <p className="mt-1 text-lg font-bold">{formatNaira(totals.heldKobo)}</p>
          </div>
          <div className="rounded-lg border border-border bg-white p-3 dark:bg-card">
            <p className="text-xs text-muted-foreground">Active now</p>
            <p className="mt-1 text-lg font-bold">{totals.activeCount}</p>
          </div>
          <div className="rounded-lg border border-border bg-white p-3 dark:bg-card">
            <p className="text-xs text-muted-foreground">Redeemed all time</p>
            <p className="mt-1 text-lg font-bold">{totals.redeemedCount}</p>
          </div>
          <div className="rounded-lg border border-border bg-white p-3 dark:bg-card">
            <p className="text-xs text-muted-foreground">Refunded (expired + cancelled)</p>
            <p className="mt-1 text-lg font-bold">{formatNaira(totals.refundedKobo)}</p>
          </div>
        </div>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search code, creator, redeemer or number"
          className="min-w-[220px] flex-1 rounded-md border border-border bg-white px-3 py-1.5 text-sm"
        />
        <select value={type} onChange={(e) => setType(e.target.value)} className="rounded-md border border-border bg-white px-3 py-1.5 text-sm">
          {TYPES.map((t) => <option key={t} value={t}>{t ? t.replace("_", " ") : "All types"}</option>)}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-md border border-border bg-white px-3 py-1.5 text-sm">
          {STATUSES.map((s) => <option key={s} value={s}>{s ? s.replace("_", " ") : "All statuses"}</option>)}
        </select>
      </div>

      {notice && <div className="mb-4 rounded-lg border border-border bg-muted/40 p-3 text-sm">{notice}</div>}
      {error && <div role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error} <button type="button" onClick={load} className="ml-2 font-semibold underline">Try again</button></div>}

      {loading ? (
        <div className="space-y-3">{[1, 2, 3].map((i) => <div key={i} className="h-16 animate-pulse rounded-lg bg-muted" />)}</div>
      ) : rows.length === 0 ? (
        <div className="rounded-lg border border-border px-4 py-8 text-center text-muted-foreground">No gifts found.</div>
      ) : (
        <>
          <div className="hidden overflow-x-auto rounded-lg border border-border lg:block">
            <table className="w-full min-w-[1000px] text-sm">
              <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="px-4 py-3">Type</th>
                  <th className="px-4 py-3">Details</th>
                  <th className="px-4 py-3">Amount</th>
                  <th className="px-4 py-3">Creator</th>
                  <th className="px-4 py-3">Redeemer</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Expiry</th>
                  <th className="px-4 py-3">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((g) => (
                  <tr key={g.id}>
                    <td className="px-4 py-3 capitalize">{g.type.replace("_", " ")}</td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {g.plan_label ?? g.network_or_biller ?? "-"}
                      {g.batch_id ? " · batch" : ""}
                      {g.recipient_phone ? ` · to ${g.recipient_phone}` : ""}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3">{formatNaira(g.amount_kobo)}</td>
                    <td className="px-4 py-3 text-xs">
                      <p>{g.creator_name ?? "-"}</p>
                      <p className="text-muted-foreground">{g.creator_phone ?? ""}</p>
                    </td>
                    <td className="px-4 py-3 text-xs">
                      {g.shared_max ? <p>{g.shared_used ?? 0} of {g.shared_max} redeemed</p> : <p>{g.redeemer_name ?? "-"}</p>}
                      <p className="text-muted-foreground">{g.shared_max ? "" : g.redeemer_phone ?? ""}</p>
                    </td>
                    <td className="px-4 py-3"><span className={statusBadge(g.status)}>{g.status}</span></td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-muted-foreground">{formatDate(g.expires_at)}</td>
                    <td className="px-4 py-3">
                      {canAct && g.status === "active" ? (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => act(g.id, "cancel")}
                            disabled={busyId === g.id}
                            className="whitespace-nowrap rounded-md border border-destructive/40 px-2 py-1 text-xs font-medium text-destructive disabled:opacity-50"
                          >
                            {busyId === g.id ? "Working..." : "Cancel and refund"}
                          </button>
                          <input
                            type="number"
                            min={1}
                            max={365}
                            value={extendDays[g.id] ?? ""}
                            onChange={(e) => setExtendDays((prev) => ({ ...prev, [g.id]: e.target.value }))}
                            placeholder="30"
                            className="w-14 rounded-md border border-border px-1.5 py-1 text-xs"
                            aria-label="Days to extend"
                          />
                          <button
                            type="button"
                            onClick={() => act(g.id, "extend")}
                            disabled={busyId === g.id || !extendDays[g.id]}
                            className="whitespace-nowrap rounded-md border border-border px-2 py-1 text-xs font-medium disabled:opacity-50"
                          >
                            Extend
                          </button>
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">{canAct ? "-" : "admin only"}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile cards */}
          <div className="space-y-3 lg:hidden">
            {rows.map((g) => (
              <div key={g.id} className="rounded-lg border border-border bg-white p-4 text-sm dark:bg-card">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium capitalize">{g.type.replace("_", " ")} {g.plan_label ? `- ${g.plan_label}` : ""}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">{g.creator_name} to {g.shared_max ? `${g.shared_used ?? 0} of ${g.shared_max} people` : g.redeemer_name ?? "nobody yet"}</p>
                  </div>
                  <span className={statusBadge(g.status)}>{g.status}</span>
                </div>
                <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                  <div><dt className="text-muted-foreground">Amount</dt><dd className="font-medium">{formatNaira(g.amount_kobo)}</dd></div>
                  <div><dt className="text-muted-foreground">Expiry</dt><dd>{formatDate(g.expires_at)}</dd></div>
                  <div className="col-span-2"><dt className="text-muted-foreground">Creator</dt><dd>{g.creator_name ?? "-"} {g.creator_phone ? `(${g.creator_phone})` : ""}</dd></div>
                  {g.redeemer_name && (
                    <div className="col-span-2"><dt className="text-muted-foreground">Redeemer</dt><dd>{g.redeemer_name} {g.redeemer_phone ? `(${g.redeemer_phone})` : ""}</dd></div>
                  )}
                </dl>
                {canAct && g.status === "active" && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <button type="button" onClick={() => act(g.id, "cancel")} disabled={busyId === g.id}
                      className="rounded-md border border-destructive/40 px-2 py-1 text-xs font-medium text-destructive disabled:opacity-50">
                      Cancel and refund
                    </button>
                    <input
                      type="number" min={1} max={365} value={extendDays[g.id] ?? ""} placeholder="30"
                      onChange={(e) => setExtendDays((prev) => ({ ...prev, [g.id]: e.target.value }))}
                      className="w-14 rounded-md border border-border px-1.5 py-1 text-xs" aria-label="Days to extend"
                    />
                    <button type="button" onClick={() => act(g.id, "extend")} disabled={busyId === g.id || !extendDays[g.id]}
                      className="rounded-md border border-border px-2 py-1 text-xs font-medium disabled:opacity-50">
                      Extend
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
          {hasMore && <p className="mt-3 text-center text-xs text-muted-foreground">Showing the newest 100 matches. Narrow the filters to see more.</p>}
        </>
      )}
    </div>
  )
}
