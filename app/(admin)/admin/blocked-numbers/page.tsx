// app/(admin)/admin/blocked-numbers/page.tsx
"use client"

import { useEffect, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatDate } from "@/lib/utils"

interface BlockedRow {
  phone_key: string
  phone_display: string
  reason: string | null
  blocked_at: string
  user_name: string | null
}

export default function BlockedNumbersPage() {
  const [rows, setRows] = useState<BlockedRow[]>([])
  const [phone, setPhone] = useState("")
  const [reason, setReason] = useState("")
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function headers() {
    const { data: { session } } = await createClient().auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}`, "Content-Type": "application/json" }
  }

  async function load() {
    setLoading(true)
    try {
      const res = await fetch("/api/admin/blocked-numbers", { headers: await headers() })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not load blocked numbers.")
      setRows(Array.isArray(data.numbers) ? data.numbers : [])
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load blocked numbers.")
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  async function block() {
    if (busy || !phone.trim()) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch("/api/admin/blocked-numbers", { method: "POST", headers: await headers(), body: JSON.stringify({ phone, reason }) })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not block this number.")
      setPhone("")
      setReason("")
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not block this number.")
    } finally {
      setBusy(false)
    }
  }

  async function unblock(r: BlockedRow) {
    if (busy || !window.confirm(`Unblock ${r.phone_display}? This number will be able to buy, spin and sign up again.`)) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/admin/blocked-numbers?phone=${encodeURIComponent(r.phone_display)}`, { method: "DELETE", headers: await headers() })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not unblock this number.")
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not unblock this number.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="p-4 sm:p-6">
      <h1 className="mb-1 text-xl font-heading font-bold sm:text-2xl">Blocked Numbers</h1>
      <p className="mb-4 text-sm text-muted-foreground">
        A blocked number cannot buy, spin or create a new account. Any format works (08060645725, +2348060645725).
      </p>

      {error && <div role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</div>}

      <div className="mb-6 flex flex-col gap-2 sm:flex-row">
        <input value={phone} onChange={(e) => setPhone(e.target.value)} onKeyDown={(e) => e.key === "Enter" && block()} inputMode="tel" placeholder="Phone number, e.g. 08060645725" className="w-full rounded-md border border-border px-3 py-2 text-sm sm:max-w-xs" />
        <input value={reason} onChange={(e) => setReason(e.target.value)} onKeyDown={(e) => e.key === "Enter" && block()} placeholder="Reason (optional)" className="w-full rounded-md border border-border px-3 py-2 text-sm sm:max-w-xs" />
        <button onClick={block} disabled={busy || !phone.trim()} className="rounded-md bg-destructive px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
          {busy ? "Working..." : "Block number"}
        </button>
      </div>

      {loading ? (
        <p className="text-muted-foreground">Loading...</p>
      ) : rows.length === 0 ? (
        <div className="rounded-lg border border-border px-4 py-8 text-center text-muted-foreground">No blocked numbers.</div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full min-w-[560px] text-sm">
            <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-4 py-3">Number</th>
                <th className="px-4 py-3">Account</th>
                <th className="px-4 py-3">Reason</th>
                <th className="px-4 py-3">Blocked</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((r) => (
                <tr key={r.phone_key}>
                  <td className="px-4 py-3 font-medium">{r.phone_display}</td>
                  <td className="px-4 py-3">{r.user_name ?? <span className="text-muted-foreground">not registered</span>}</td>
                  <td className="px-4 py-3">{r.reason ?? "-"}</td>
                  <td className="px-4 py-3 text-muted-foreground">{formatDate(r.blocked_at)}</td>
                  <td className="px-4 py-3 text-right">
                    <button onClick={() => unblock(r)} disabled={busy} className="text-xs text-accent hover:underline disabled:opacity-50">Unblock</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
