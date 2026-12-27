// app/(dashboard)/gifts/batches/[id]/page.tsx
// One batch: every code with its status and redeemed count, Download CSV
// (code, type, value, network, link, status, expiry), Copy all, and a
// one-tap "Cancel all unredeemed codes" action for an automatic refund.
"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { useParams, useRouter } from "next/navigation"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { GIFT_TYPE_LABELS, type GiftType } from "@/lib/giftTypes"

interface Batch {
  id: string
  type: string
  label: string | null
  shared_message: string | null
  quantity: number
  unit_amount_kobo: number
  total_debited_kobo: number
  network_or_biller: string | null
  plan_label: string | null
  status: string
  created_at: string
}

interface CodeRow {
  id: string
  status: string
  expiresAt: string
  redeemedAt: string | null
  valueLabel: string
  code: string | null
}

const STATUS_BADGES: Record<string, string> = {
  active: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300",
  redeemed: "bg-violet-50 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300",
  expired: "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300",
  cancelled: "bg-muted text-muted-foreground",
}

export default function BatchDetailPage() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const [batch, setBatch] = useState<Batch | null>(null)
  const [codes, setCodes] = useState<CodeRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)

  const authHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token ?? ""}` }
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const headers = await authHeader()
      const res = await fetch(`/api/gifts/batches/${id}`, { headers })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not load this batch.")
      setBatch(data.batch)
      setCodes(data.codes ?? [])
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load this batch.")
    } finally {
      setLoading(false)
    }
  }, [authHeader, id])

  useEffect(() => { load() }, [load])

  const openCodes = codes.filter((c) => c.status === "active")

  function shareLinkFor(code: string): string {
    return `${window.location.origin}/gift/redeem?code=${encodeURIComponent(code)}`
  }

  function copyAll() {
    const text = codes.map((c) => `${c.code ?? ""}    ${shareLinkFor(c.code ?? "")}`).join("\n")
    navigator.clipboard?.writeText(text).then(
      () => setNotice("All codes and links copied."),
      () => setNotice("Could not copy automatically. Please download the CSV instead."),
    )
  }

  function downloadCsv() {
    const rows = [["code", "type", "value", "network", "link", "status", "expiry"]]
    for (const c of codes) {
      rows.push([
        c.code ?? "",
        batch ? (GIFT_TYPE_LABELS[batch.type as GiftType] ?? batch.type) : "",
        c.valueLabel,
        (batch?.network_or_biller ?? ""),
        shareLinkFor(c.code ?? ""),
        c.status,
        String(c.expiresAt).slice(0, 10),
      ])
    }
    const csv = rows.map((r) => r.map((v) => `"${String(v).replaceAll('"', '""')}"`).join(",")).join("\n")
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `gift-batch-${(batch?.label ?? id).toString().replace(/[^a-z0-9-]+/gi, "-").toLowerCase()}.csv`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  async function cancelAll() {
    if (cancelling || openCodes.length === 0) return
    setCancelling(true)
    setNotice(null)
    try {
      const headers = await authHeader()
      const res = await fetch(`/api/gifts/batches/${id}/cancel`, { method: "POST", headers })
      const data = await res.json().catch(() => ({}))
      setNotice(data.message ?? (res.ok ? "Codes cancelled." : (data.error ?? "Could not cancel the batch.")))
      if (res.ok) await load()
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not cancel the batch.")
    } finally {
      setCancelling(false)
    }
  }

  if (loading) {
    return <div className="container max-w-md py-8"><div className="h-40 animate-pulse rounded-lg bg-muted" /></div>
  }
  if (error || !batch) {
    return (
      <div className="container max-w-md py-8">
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">{error ?? "Batch not found."}</div>
        <Link href="/gifts/bulk" className="mt-4 inline-block text-sm font-medium text-primary underline">Back to batches</Link>
      </div>
    )
  }

  const redeemedCount = codes.filter((c) => c.status === "redeemed").length

  return (
    <div className="container max-w-md py-8">
      <button type="button" onClick={() => router.push("/gifts/bulk")} className="mb-2 text-sm font-medium text-primary underline">Back to batches</button>
      <h1 className="text-xl font-heading font-bold text-secondary-text">{batch.label ?? `${GIFT_TYPE_LABELS[batch.type as GiftType] ?? batch.type} batch`}</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {GIFT_TYPE_LABELS[batch.type as GiftType] ?? batch.type}
        {batch.plan_label ? ` - ${batch.plan_label}` : ""}
        {batch.network_or_biller && !batch.plan_label ? ` - ${batch.network_or_biller}` : ""}
        {" · "}{formatNaira(batch.unit_amount_kobo)} each · created {String(batch.created_at).slice(0, 10)}
      </p>

      <div className="mt-4 grid grid-cols-3 gap-2 text-center">
        <div className="rounded-lg border border-border p-3">
          <p className="text-lg font-bold">{codes.length}</p>
          <p className="text-xs text-muted-foreground">Codes</p>
        </div>
        <div className="rounded-lg border border-border p-3">
          <p className="text-lg font-bold">{redeemedCount}</p>
          <p className="text-xs text-muted-foreground">Redeemed</p>
        </div>
        <div className="rounded-lg border border-border p-3">
          <p className="text-lg font-bold">{openCodes.length}</p>
          <p className="text-xs text-muted-foreground">Still open</p>
        </div>
      </div>

      {notice && <div className="mt-4 rounded-md border border-border bg-muted/40 p-3 text-sm text-secondary-text">{notice}</div>}

      <div className="mt-4 grid grid-cols-2 gap-2">
        <button type="button" onClick={downloadCsv} className="rounded-md border border-border py-2 text-sm font-medium">Download CSV</button>
        <button type="button" onClick={copyAll} className="rounded-md border border-border py-2 text-sm font-medium">Copy all</button>
      </div>
      {openCodes.length > 0 && (
        <button
          type="button"
          onClick={cancelAll}
          disabled={cancelling}
          className="mt-2 w-full rounded-md border border-destructive/40 py-2 text-sm font-medium text-destructive disabled:opacity-50"
        >
          {cancelling ? "Cancelling..." : `Cancel all ${openCodes.length} unredeemed codes and refund ${formatNaira(openCodes.length * batch.unit_amount_kobo)}`}
        </button>
      )}

      <div className="mt-6 space-y-2">
        {codes.map((c) => (
          <div key={c.id} className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm">
            <span className="min-w-0 truncate font-mono text-xs tracking-wider">{c.code ?? "unavailable"}</span>
            <div className="flex shrink-0 items-center gap-2">
              <span className={`rounded-full px-2 py-0.5 text-xs font-medium capitalize ${STATUS_BADGES[c.status] ?? ""}`}>{c.status}</span>
              {c.code && (
                <button
                  type="button"
                  onClick={() => navigator.clipboard?.writeText(shareLinkFor(c.code!)).then(() => setNotice("Link copied."), () => {})}
                  className="rounded border border-border px-2 py-0.5 text-xs"
                >
                  Copy link
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
