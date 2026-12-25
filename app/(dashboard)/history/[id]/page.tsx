// app/(dashboard)/history/[id]/page.tsx
"use client"
// RETENTION FEATURE — permalink transaction detail. Every order gets a
// shareable URL (/history/<id>) with the full receipt: status, amount,
// delivered PINs/tokens, gift message, and the wallet ledger rows behind
// it. Works together with lib/receiptImage.ts ("Share as image") so the
// receipt can be sent to anyone as a real picture.
import Link from "next/link"
import { useParams } from "next/navigation"
import { useCallback, useEffect, useState } from "react"
import {
  ArrowDownToLine, ArrowLeft, ArrowUpRight, CheckCircle2, Clock3, Copy, Image, XCircle,
} from "lucide-react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira, formatDate } from "@/lib/utils"
import { shareOrDownloadReceiptImage } from "@/lib/receiptImage"
import { ReceiptButton } from "@/components/dashboard/ReceiptButton"
import { beneficiaryBuyHref } from "@/lib/beneficiaryBuy"

interface OrderRow {
  id: string
  service_type: string
  network_or_biller: string
  recipient: string
  plan_code: string | null
  amount_kobo: number
  base_amount_kobo?: number | null
  display_amount_kobo?: number
  is_free_prize?: boolean
  status: string
  failure_reason?: string | null
  delivered_data?: string | null
  gift_message?: string | null
  created_at: string
}

interface WalletTxRow {
  id: string
  type: string
  direction: "credit" | "debit"
  amount_kobo: number
  balance_after_kobo: number
  reference: string
  status: string
  created_at: string
}

interface DeliveredPin { pin: string; serialNumber?: string }
interface OrderDeliveredData { pins?: DeliveredPin[]; token?: string; units?: string; deliveryNote?: string }

const WALLET_TYPE_LABELS: Record<string, string> = {
  funding: "Wallet Funding", purchase: "Purchase", refund: "Refund", cashback: "Cashback", referral_bonus: "Referral Bonus",
  reseller_upgrade: "Reseller Upgrade", admin_adjustment: "Adjustment", deposit_bonus: "Deposit Bonus", spin_reward: "Spin & Win Prize", korapay_charge: "Deposit Charges",
  ambassador_commission: "Ambassador Commission", ambassador_tier_bonus: "Ambassador Tier Bonus", ambassador_payout: "Ambassador Payout",
  a2c_credit: "Airtime-to-Cash", rewards_withdrawal: "Rewards Withdrawal", savings_lock: "Vault Deposit", savings_unlock: "Vault Withdrawal",
}

function statusMeta(status: string) {
  const s = status.toLowerCase()
  if (s === "success" || s === "completed") return { className: "text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40", Icon: CheckCircle2 }
  if (s === "failed" || s === "reversed" || s === "refunded") return { className: "text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40", Icon: XCircle }
  return { className: "text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40", Icon: Clock3 }
}

function parseDelivered(value?: string | null) {
  if (!value) return null
  try { return JSON.parse(value) as OrderDeliveredData } catch { return null }
}

export default function TransactionDetailPage() {
  const params = useParams<{ id: string }>()
  const id = params?.id
  const [order, setOrder] = useState<OrderRow | null>(null)
  const [walletRows, setWalletRows] = useState<WalletTxRow[]>([])
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [sharing, setSharing] = useState(false)
  const [shareNote, setShareNote] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!id) return
    setLoading(true)
    setError(null)
    setNotFound(false)
    try {
      const supabase = createClient()
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.access_token) throw new Error("Your session has expired. Sign in again to view this receipt.")
      const res = await fetch(`/api/history/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      })
      const data = await res.json().catch(() => ({}))
      if (res.status === 404) { setNotFound(true); return }
      if (!res.ok) throw new Error(data.error ?? "We couldn't load this transaction.")
      setOrder(data.order ?? null)
      setWalletRows(Array.isArray(data.walletTransactions) ? data.walletTransactions : [])
    } catch (err) {
      setError(err instanceof Error ? err.message : "We couldn't load this transaction.")
    } finally {
      setLoading(false)
    }
  }, [id])

  useEffect(() => {
    void load()
  }, [load])

  const copy = async (value: string) => {
    try {
      await navigator.clipboard?.writeText(value)
      setCopied(value)
      window.setTimeout(() => setCopied(null), 1400)
    } catch {}
  }

  async function shareImage() {
    if (!order || sharing) return
    setSharing(true)
    setShareNote(null)
    try {
      const outcome = await shareOrDownloadReceiptImage({
        service: `${order.service_type.replaceAll("_", " ")} · ${order.network_or_biller}`,
        reference: order.id,
        amount: formatNaira(order.display_amount_kobo ?? order.amount_kobo),
        status: order.status,
        date: formatDate(order.created_at),
        recipient: order.recipient,
        giftMessage: order.gift_message,
      })
      setShareNote(outcome === "shared" ? "Shared!" : "Receipt image downloaded.")
    } catch {
      // User closed the share sheet, or the device can't render — stay quiet.
      setShareNote(null)
    } finally {
      setSharing(false)
    }
  }

  if (loading) {
    return (
      <div className="container max-w-2xl py-8">
        <div className="mb-5 h-8 w-40 animate-pulse rounded-lg bg-muted" />
        <div className="h-64 animate-pulse rounded-2xl border border-border bg-muted/60" />
      </div>
    )
  }

  if (notFound || !order) {
    return (
      <div className="container max-w-2xl py-8">
        <Link href="/history" className="mb-5 inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline"><ArrowLeft className="h-4 w-4" /> Back to history</Link>
        <div className="rounded-2xl border border-dashed border-border bg-card px-6 py-14 text-center">
          <h1 className="font-semibold text-secondary">Transaction not found</h1>
          <p className="mt-1 text-sm text-muted-foreground">It may belong to another account, or it may have been removed.</p>
        </div>
      </div>
    )
  }

  const meta = statusMeta(order.status)
  const amount = order.display_amount_kobo ?? order.amount_kobo
  const delivered = parseDelivered(order.delivered_data)
  const repeat = beneficiaryBuyHref({ service_type: order.service_type, network_or_biller: order.network_or_biller, recipient: order.recipient })

  return (
    <div className="container max-w-2xl py-8">
      <Link href="/history" className="mb-5 inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline"><ArrowLeft className="h-4 w-4" /> Back to history</Link>

      {error && <p role="alert" className="mb-4 rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}

      {/* Status hero */}
      <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-start gap-3 border-b border-border p-5">
          <span className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-xl ${meta.className}`}><meta.Icon className="h-5 w-5" /></span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold capitalize text-secondary">{order.service_type.replaceAll("_", " ")} · {order.network_or_biller}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{formatDate(order.created_at)}</p>
          </div>
          <div className="shrink-0 text-right">
            <p className="text-xl font-bold text-secondary">{formatNaira(amount)}</p>
            <span className={`mt-1 inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize ${meta.className}`}>{order.status}</span>
          </div>
        </div>

        <dl className="grid grid-cols-2 gap-3 p-5 text-xs">
          <Detail label="Recipient" value={order.recipient} onCopy={() => void copy(order.recipient)} copied={copied === order.recipient} />
          <Detail label="Reference" value={order.id} onCopy={() => void copy(order.id)} copied={copied === order.id} mono />
          {order.plan_code && <Detail label="Plan" value={order.plan_code.replaceAll("_", " ")} />}
          {order.is_free_prize && <Detail label="Note" value="Delivered as a free prize" />}
        </dl>
      </div>

      {order.gift_message && (
        <div className="mt-4 rounded-2xl border border-pink-200 bg-pink-50 p-4 dark:border-pink-900/60 dark:bg-pink-950/40">
          <p className="text-sm font-semibold text-pink-900 dark:text-pink-100">🎁 This was a gift</p>
          <p className="mt-1 break-words text-sm text-pink-900 dark:text-pink-100">&ldquo;{order.gift_message}&rdquo;</p>
        </div>
      )}

      {order.failure_reason && (
        <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-100">
          <p className="font-semibold">What happened</p>
          <p className="mt-1 break-words">{order.failure_reason}</p>
        </div>
      )}

      {delivered?.pins?.length ? (
        <div className="mt-4 rounded-2xl border border-border bg-card p-5">
          <p className="text-sm font-semibold text-secondary">Delivered PINs</p>
          {delivered.pins.map((p, i) => (
            <div key={i} className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-primary/15 bg-muted/20 p-3">
              <div className="min-w-0">
                <p className="break-all font-mono text-sm font-semibold tracking-wide text-secondary">{p.pin}</p>
                {p.serialNumber && <p className="mt-1 text-[11px] text-muted-foreground">Serial: {p.serialNumber}</p>}
              </div>
              <button type="button" onClick={() => void copy(p.pin)} className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border px-2.5 py-2 text-xs font-medium text-secondary hover:bg-muted">
                <Copy className="h-3.5 w-3.5" />{copied === p.pin ? "Copied" : "Copy"}
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {delivered?.token && (
        <div className="mt-4 rounded-2xl border border-border bg-card p-5">
          <p className="text-sm font-semibold text-secondary">Delivered token</p>
          <div className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-primary/15 bg-muted/20 p-3">
            <p className="break-all font-mono text-sm font-semibold tracking-wide text-secondary">{delivered.token}</p>
            <button type="button" onClick={() => void copy(delivered.token!)} className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border px-2.5 py-2 text-xs font-medium text-secondary hover:bg-muted">
              <Copy className="h-3.5 w-3.5" />{copied === delivered.token ? "Copied" : "Copy"}
            </button>
          </div>
          {delivered.units && <p className="mt-2 text-xs text-muted-foreground">{delivered.units}</p>}
        </div>
      )}

      {delivered?.deliveryNote && (
        <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-100">
          {delivered.deliveryNote}
        </div>
      )}

      {/* Wallet ledger behind this order */}
      {walletRows.length > 0 && (
        <div className="mt-4 overflow-hidden rounded-2xl border border-border bg-card">
          <p className="border-b border-border p-4 text-sm font-semibold text-secondary">Wallet activity for this order</p>
          <div className="divide-y divide-border">
            {walletRows.map((tx) => (
              <div key={tx.id} className="flex items-center gap-3 p-4">
                <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${tx.direction === "credit" ? "text-emerald-600 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40" : "text-red-600 dark:text-red-300 bg-red-50 dark:bg-red-950/40"}`}>
                  {tx.direction === "credit" ? <ArrowDownToLine className="h-4 w-4" /> : <ArrowUpRight className="h-4 w-4" />}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium capitalize text-secondary">{WALLET_TYPE_LABELS[tx.type] ?? tx.type.replaceAll("_", " ")}</p>
                  <p className="text-[11px] text-muted-foreground">{formatDate(tx.created_at)}</p>
                </div>
                <p className={`text-sm font-semibold tabular-nums ${tx.direction === "credit" ? "text-emerald-700 dark:text-emerald-300" : "text-secondary"}`}>
                  {tx.direction === "credit" ? "+" : "-"}{formatNaira(tx.amount_kobo)}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Actions */}
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <ReceiptButton
          service={`${order.service_type.replaceAll("_", " ")} · ${order.network_or_biller}`}
          reference={order.id}
          amount={formatNaira(amount)}
          status={order.status}
          date={formatDate(order.created_at)}
          recipient={order.recipient}
        />
        <button
          type="button"
          onClick={() => void shareImage()}
          disabled={sharing}
          className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-3.5 py-2.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
        >
          <Image className="h-3.5 w-3.5" />
          {sharing ? "Rendering…" : "Share as image"}
        </button>
        {repeat && (
          <Link href={repeat} className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs font-semibold text-secondary transition hover:border-primary/40 hover:text-primary">
            <ArrowUpRight className="h-3.5 w-3.5" /> Buy again
          </Link>
        )}
      </div>
      {shareNote && <p className="mt-2 text-xs font-medium text-emerald-700 dark:text-emerald-300" role="status">{shareNote}</p>}
      {copied && <div className="fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-full bg-secondary px-4 py-2 text-xs font-semibold text-white shadow-lg">Copied to clipboard</div>}
    </div>
  )
}

function Detail({ label, value, onCopy, copied, mono }: { label: string; value: string; onCopy?: () => void; copied?: boolean; mono?: boolean }) {
  return (
    <div className="rounded-xl border border-border bg-muted/20 p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</p>
      <div className="mt-1 flex items-center gap-2">
        <p className={`min-w-0 flex-1 break-words font-medium text-secondary ${mono ? "font-mono text-xs" : "text-xs"}`}>{value}</p>
        {onCopy && (
          <button type="button" onClick={onCopy} aria-label={`Copy ${label}`} className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-primary">
            {copied ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
        )}
      </div>
    </div>
  )
}
