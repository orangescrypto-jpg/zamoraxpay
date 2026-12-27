// app/(dashboard)/gifts/page.tsx
// Gift Services hub: Create a Gift, Redeem a Gift, then My Gifts with
// status tabs (Active, Redeemed, Expired, Cancelled), plus a short
// "How gifts work" help card and a link to bulk giveaways.
"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { useAuth } from "@/hooks/useAuth"
import { createClient } from "@/src/services/providers/supabase/client"
import { GIFT_TYPE_LABELS, type GiftType } from "@/lib/giftTypes"

interface GiftRow {
  id: string
  type: string
  status: string
  amountLabel: string
  amountKobo: number
  networkOrBiller: string | null
  planLabel: string | null
  quantity: number
  batchId: string | null
  redeemerUserId: string | null
  sharedMax: number | null
  sharedUsed: number | null
  redeemedAt: string | null
  expiresAt: string
  createdAt: string
  code: string | null
}

const TABS = ["active", "redeemed", "expired", "cancelled"] as const
const TAB_LABELS: Record<(typeof TABS)[number], string> = {
  active: "Active",
  redeemed: "Redeemed",
  expired: "Expired",
  cancelled: "Cancelled",
}

const STATUS_BADGES: Record<string, string> = {
  active: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300",
  redeemed: "bg-violet-50 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300",
  expired: "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300",
  cancelled: "bg-muted text-muted-foreground",
}

function giftTitle(g: GiftRow): string {
  const label = GIFT_TYPE_LABELS[g.type as GiftType] ?? g.type
  const detail = g.planLabel ?? g.networkOrBiller ?? ""
  return `${label}${detail ? ` - ${detail}` : ""}${g.type === "exam_pin" && g.quantity > 1 ? ` x ${g.quantity}` : ""}`
}

export default function GiftsPage() {
  const { user } = useAuth()
  const [tab, setTab] = useState<(typeof TABS)[number]>("active")
  const [gifts, setGifts] = useState<GiftRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [revealed, setRevealed] = useState<Record<string, string>>({})
  const [notice, setNotice] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState<string | null>(null)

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
      const res = await fetch(`/api/gifts/list?status=${tab}`, { headers })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not load your gifts.")
      setGifts(data.gifts ?? [])
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load your gifts.")
      setGifts([])
    } finally {
      setLoading(false)
    }
  }, [authHeader, tab])

  useEffect(() => {
    load()
  }, [load])

  async function revealCode(giftId: string) {
    setNotice(null)
    try {
      const headers = await authHeader()
      const res = await fetch("/api/gifts/reveal", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ giftId }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not reveal the code.")
      setRevealed((prev) => ({ ...prev, [giftId]: data.code }))
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not reveal the code.")
    }
  }

  async function cancelGift(giftId: string) {
    setCancelling(giftId)
    setNotice(null)
    try {
      const headers = await authHeader()
      const res = await fetch("/api/gifts/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ giftId }),
      })
      const data = await res.json().catch(() => ({}))
      setNotice(data.message ?? (res.ok ? "Gift cancelled." : (data.error ?? "Could not cancel the gift.")))
      if (res.ok) await load()
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not cancel the gift.")
    } finally {
      setCancelling(null)
    }
  }

  function copyText(text: string, what: string) {
    navigator.clipboard?.writeText(text).then(
      () => setNotice(`${what} copied.`),
      () => setNotice(`Could not copy automatically. Please select the ${what.toLowerCase()} and copy it.`),
    )
  }

  return (
    <div className="container max-w-md py-8">
      <h1 className="mb-2 text-2xl font-heading font-bold text-secondary-text">Gift Services</h1>
      <p className="mb-6 text-sm text-muted-foreground">Send airtime, data, wallet money and more as a gift code. Anyone with a ZamoraxPay account can redeem it.</p>

      <div className="mb-6 grid grid-cols-2 gap-3">
        <Link
          href="/gifts/bulk"
          className="rounded-2xl bg-gradient-to-br from-pink-500 to-rose-600 p-4 text-white shadow-sm active:scale-[0.98] transition"
        >
          <p className="text-lg font-heading font-semibold">Shared code</p>
          <p className="mt-1 text-xs text-white/80">One code that several people can redeem.</p>
        </Link>
        <Link
          href="/gifts/bulk?tab=bulk"
          className="rounded-2xl bg-gradient-to-br from-amber-500 to-orange-600 p-4 text-white shadow-sm active:scale-[0.98] transition"
        >
          <p className="text-lg font-heading font-semibold">Bulk codes</p>
          <p className="mt-1 text-xs text-white/80">Many separate codes, one for each person.</p>
        </Link>
        <Link
          href="/gift/redeem"
          className="col-span-2 rounded-2xl bg-gradient-to-br from-violet-500 to-purple-600 p-4 text-white shadow-sm active:scale-[0.98] transition"
        >
          <p className="text-lg font-heading font-semibold">Redeem a Gift</p>
          <p className="mt-1 text-xs text-white/80">Got a code? Enter it and claim your gift.</p>
        </Link>
      </div>

      <div className="mb-6 rounded-2xl border border-border bg-muted/40 p-4">
        <p className="text-sm font-semibold text-secondary-text">How gifts work</p>
        <ol className="mt-2 list-decimal space-y-1 pl-4 text-xs text-muted-foreground">
          <li>You pick a gift, pay from your wallet, and get a code.</li>
          <li>Share the code or link with the person you want to treat.</li>
          <li>They open Redeem, sign in, and the gift is delivered to them.</li>
          <li>Unredeemed gifts expire after a while and the money returns to your wallet automatically.</li>
        </ol>
      </div>

      <div className="mb-3 flex items-center justify-between">
        <h2 className="font-heading font-semibold text-secondary-text">My Gifts</h2>
        <Link href="/gift/redeem" className="text-xs font-medium text-primary underline">Redeem a code</Link>
      </div>

      <div className="mb-3 grid grid-cols-4 gap-1.5">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={`rounded-md border py-1.5 text-xs font-medium ${tab === t ? "border-primary bg-primary/10 text-primary" : "border-border text-secondary-text"}`}
          >
            {TAB_LABELS[t]}
          </button>
        ))}
      </div>

      {notice && (
        <div className="mb-3 rounded-md border border-border bg-muted/40 p-3 text-sm text-secondary-text">{notice}</div>
      )}
      {error && (
        <div className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">{error}</div>
      )}
      {loading ? (
        <div className="space-y-3" aria-label="Loading gifts">{[1, 2, 3].map((i) => <div key={i} className="h-20 animate-pulse rounded-lg bg-muted" />)}</div>
      ) : gifts.length === 0 ? (
        <div className="rounded-lg border border-border px-4 py-8 text-center text-sm text-muted-foreground">
          No {TAB_LABELS[tab].toLowerCase()} gifts yet. Create one and it will show up here.
        </div>
      ) : (
        <div className="space-y-3">
          {gifts.map((g) => (
            <div key={g.id} className="rounded-lg border border-border bg-white p-4 text-sm dark:bg-card">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium">{giftTitle(g)}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Created {g.createdAt.slice(0, 10)} · Expires {String(g.expiresAt).slice(0, 10)}
                  </p>
                </div>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium capitalize ${STATUS_BADGES[g.status] ?? ""}`}>{g.status}</span>
              </div>

              <p className="mt-2 font-semibold">{g.amountLabel}{g.sharedMax ? " each" : ""}</p>
              {g.sharedMax ? (
                <div className="mt-2">
                  <p className="text-xs text-muted-foreground">{g.sharedUsed ?? 0} of {g.sharedMax} people have redeemed this code</p>
                  <div className="mt-1 h-1.5 w-full rounded-full bg-muted">
                    <div className="h-1.5 rounded-full bg-primary" style={{ width: `${Math.min(100, ((g.sharedUsed ?? 0) / g.sharedMax) * 100)}%` }} />
                  </div>
                </div>
              ) : null}

              {g.status === "active" && (
                <div className="mt-3 space-y-2">
                  {revealed[g.id] ? (
                    <div className="flex items-center justify-between gap-2 rounded-md bg-muted px-3 py-2">
                      <span className="font-mono tracking-widest">{revealed[g.id]}</span>
                      <button type="button" onClick={() => copyText(revealed[g.id], "Code")} className="shrink-0 rounded border border-border px-2 py-1 text-xs">
                        Copy
                      </button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => revealCode(g.id)} className="text-xs font-medium text-primary underline">
                      Show code
                    </button>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => copyText(`${window.location.origin}/gift/redeem?code=${encodeURIComponent(revealed[g.id])}`, "Link")}
                      disabled={!revealed[g.id]}
                      className="rounded-md border border-border px-3 py-1.5 text-xs font-medium disabled:opacity-40"
                    >
                      Copy link
                    </button>
                    <button
                      type="button"
                      onClick={() => cancelGift(g.id)}
                      disabled={cancelling === g.id}
                      className="rounded-md border border-destructive/40 px-3 py-1.5 text-xs font-medium text-destructive disabled:opacity-50"
                    >
                      {cancelling === g.id ? "Cancelling..." : g.sharedMax ? "Cancel and refund unused" : "Cancel and refund"}
                    </button>
                  </div>
                </div>
              )}

              {g.status === "redeemed" && (
                <p className="mt-2 text-xs text-muted-foreground">Redeemed {g.redeemedAt ? String(g.redeemedAt).slice(0, 10) : ""}{g.batchId ? " · part of a giveaway batch" : ""}</p>
              )}
            </div>
          ))}
        </div>
      )}

      {user && !user.hasTransactionPin && (
        <div className="mt-6 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          You need a transaction PIN before you can create gifts.{" "}
          <Link href="/settings" className="font-medium underline">Set your PIN in Settings</Link>
        </div>
      )}
    </div>
  )
}
