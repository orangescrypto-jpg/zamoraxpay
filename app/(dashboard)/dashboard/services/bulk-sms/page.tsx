// app/(dashboard)/dashboard/services/bulk-sms/page.tsx
// Bulk SMS (Phase 6): compose with a live segment counter, recipients from
// paste / CSV upload / a saved contact group, price preview, PIN review,
// and a status history list. Priced as estimated units x the admin-set
// unit price; the provider's real units are reconciled server-side and any
// mismatch is flagged for review (never silently recharged).
"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { ResultBanner } from "@/components/ui/result-banner"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { StepHeader } from "@/components/dashboard/StepHeader"
import { MessageSquareText, Upload, Users, FileText, CheckCircle2, Clock3, XCircle, AlertTriangle } from "lucide-react"

interface BatchSummary {
  id: string
  name: string
  numberCount: number
}

interface SmsOrder {
  id: string
  sender: string
  recipientCount: number
  message: string
  estimatedUnits: number
  units: number | null
  chargedKobo: number
  status: string
  failureReason: string | null
  createdAt: string
}

interface Segmentation {
  unicode: boolean
  charsPerPart: number
  parts: number
}

// Client-side mirror of bulkSmsService.segmentMessage so the counter is live.
const GSM7_CHARS = new Set([
  "@", "£", "$", "¥", "è", "é", "ù", "ì", "ò", "Ç", "\n", "Ø", "ø", "\r", "Å", "å", "Δ", "_", "Φ", "Γ", "Λ", "Ω",
  "Π", "Ψ", "Σ", "Θ", "Ξ", "Æ", "æ", "ß", "É", "!", "\"", "#", "¤", "%", "&", "'", "(", ")", "*", "+", ",", "-",
  ".", "/", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", ":", ";", "<", "=", ">", "?", "¡", "A", "B", "C",
  "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y",
  "Z", "Ä", "Ö", "Ñ", "Ü", "§", "¿", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o",
  "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z", "ä", "ö", "ñ", "ü", "à", "^", "{}", "\\", "[", "~", "]",
  "|", "€", " ",
])

function segmentMessage(message: string): Segmentation {
  const unicode = [...message].some((c) => !GSM7_CHARS.has(c))
  const length = message.length
  const singleLimit = unicode ? 70 : 160
  const multipartLimit = unicode ? 67 : 153
  if (length <= singleLimit) return { unicode, charsPerPart: singleLimit, parts: length > 0 ? 1 : 0 }
  return { unicode, charsPerPart: multipartLimit, parts: Math.ceil(length / multipartLimit) }
}

function statusBadge(status: string) {
  switch (status) {
    case "success":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200">
          <CheckCircle2 className="h-3 w-3" /> Sent
        </span>
      )
    case "pending":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-bold text-sky-800 dark:bg-sky-900/50 dark:text-sky-200">
          <Clock3 className="h-3 w-3" /> Queued
        </span>
      )
    case "needs_review":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-900/50 dark:text-amber-200">
          <AlertTriangle className="h-3 w-3" /> In review
        </span>
      )
    default:
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800 dark:bg-rose-900/50 dark:text-rose-200">
          <XCircle className="h-3 w-3" /> Failed
        </span>
      )
  }
}

function BulkSmsInner() {
  const [sender, setSender] = useState("")
  const [recipientsText, setRecipientsText] = useState("")
  const [message, setMessage] = useState("")
  const [batches, setBatches] = useState<BatchSummary[]>([])
  const [batchId, setBatchId] = useState("")
  const [pin, setPin] = useState("")
  const [loading, setLoading] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string; needsReview?: boolean } | null>(null)
  const [pricePerUnitKobo, setPricePerUnitKobo] = useState(400)
  const [maxRecipients, setMaxRecipients] = useState(500)
  const [orders, setOrders] = useState<SmsOrder[]>([])
  const [count, setCount] = useState(0)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const segmentation = useMemo(() => segmentMessage(message), [message])
  const estimatedUnits = segmentation.parts * count
  const totalKobo = estimatedUnits * pricePerUnitKobo

  const loadHistory = useCallback(async () => {
    try {
      const supabase = createClient()
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch("/api/bulk-sms", { headers: { Authorization: `Bearer ${session?.access_token ?? ""}` } })
      if (!res.ok) return
      const data = await res.json()
      setOrders(data.orders ?? [])
      setPricePerUnitKobo(data.pricePerUnitKobo ?? 400)
      setMaxRecipients(data.maxRecipients ?? 500)
    } catch {
      // History is decorative - never block composing.
    }
  }, [])

  useEffect(() => {
    loadHistory()
    // Load the user's saved contact groups for the "pick a group" option.
    ;(async () => {
      try {
        const supabase = createClient()
        const { data: { session } } = await supabase.auth.getSession()
        const res = await fetch("/api/contact-batches", { headers: { Authorization: `Bearer ${session?.access_token ?? ""}` } })
        if (res.ok) setBatches((await res.json()).batches ?? [])
      } catch {}
    })()
  }, [loadHistory])

  // Debounced recipient-count sync with the server-side parser (it also
  // dedupes and caps at maxRecipients, so the preview matches the charge).
  useEffect(() => {
    if (!recipientsText.trim()) {
      const handle = setTimeout(() => setCount(0), 0)
      return () => clearTimeout(handle)
    }
    const handle = setTimeout(() => {
      const tokens = recipientsText.split(/[\s,;\n]+/).map((t) => t.trim()).filter(Boolean)
      const seen = new Set<string>()
      let valid = 0
      for (const token of tokens) {
        const digits = token.replace(/\D/g, "")
        const normalized = digits.startsWith("234") ? `0${digits.slice(3)}` : digits.startsWith("0") && digits.length === 11 ? digits : digits.length === 10 ? `0${digits}` : digits
        if (!/^0(70|80|90)\d{8}$/.test(normalized)) continue
        const intl = `234${normalized.slice(1)}`
        if (seen.has(intl)) continue
        if (valid >= maxRecipients) break
        seen.add(intl)
        valid++
      }
      setCount(valid)
    }, 300)
    return () => clearTimeout(handle)
  }, [recipientsText, maxRecipients])

  function handleCsvFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      const text = String(reader.result ?? "")
      // CSV: take the first column of every line (phone numbers), or the
      // whole text when there is no comma structure.
      const lines = text.split(/\r?\n/).filter(Boolean)
      const phones = lines.map((line) => (line.includes(",") ? line.split(",")[0] : line)).join(",")
      setRecipientsText((prev) => (prev ? `${prev},${phones}` : phones))
    }
    reader.readAsText(file)
  }

  async function applyBatch(id: string) {
    setBatchId(id)
    if (!id) return
    try {
      const supabase = createClient()
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch(`/api/contact-batches/${id}`, { headers: { Authorization: `Bearer ${session?.access_token ?? ""}` } })
      if (!res.ok) return
      const batch = await res.json()
      setRecipientsText((batch.numbers ?? []).map((n: { phone: string }) => n.phone).join(","))
    } catch {}
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!sender.trim() || !message.trim() || count === 0) return
    const senderError =
      sender.trim().length > 11 ? "Sender name must be 11 characters or fewer"
      : !/^[a-zA-Z0-9]+$/.test(sender.trim()) ? "Sender name can only use letters and numbers"
      : null
    if (senderError) { setResult({ success: false, message: senderError }); return }
    setResult(null)
    setReviewOpen(true)
  }

  async function confirmPurchaseReview() {
    setReviewOpen(false)
    setLoading(true)
    try {
      const supabase = createClient()
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch("/api/bulk-sms", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token ?? ""}` },
        body: JSON.stringify({ sender: sender.trim(), recipientsText, message: message.trim(), transactionPin: pin, batchId: batchId || undefined }),
      })
      const data = await res.json().catch(() => ({}))
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "The send could not be completed.", needsReview: data.needsReview })
      if (data.success) {
        setMessage("")
        setPin("")
        void loadHistory()
      }
    } catch (err) {
      setResult({ success: false, message: err instanceof Error ? err.message : "Bulk SMS send failed. Please try again." })
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="py-2">
      <StepHeader steps={["Compose", "Review", "Sent"]} current={result?.success ? 2 : 0} className="mb-5 max-w-md" />

      {result && (
        <ResultBanner
          className="mb-4"
          variant={result.needsReview ? "warning" : result.success ? "success" : "error"}
          title={result.needsReview ? "Sent, pending review" : result.success ? "Sent" : "Send failed"}
          message={result.message}
          onDismiss={() => setResult(null)}
        />
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="mb-1 block text-sm font-medium text-secondary-text">Sender name</label>
          <input
            required
            value={sender}
            onChange={(e) => setSender(e.target.value.replace(/[^a-zA-Z0-9]/g, "").slice(0, 11))}
            placeholder="ZamoraxPay"
            className="w-full rounded-md border border-border px-3 py-2 text-sm"
          />
          <p className="mt-1 text-xs text-muted-foreground">Up to 11 letters or numbers. Shows as the sender on recipients&apos; phones.</p>
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label className="text-sm font-medium text-secondary-text">Recipients</label>
            <button type="button" onClick={() => fileInputRef.current?.click()} className="inline-flex items-center gap-1 text-xs font-medium text-primary underline">
              <Upload className="h-3 w-3" /> Upload CSV
            </button>
            <input ref={fileInputRef} type="file" accept=".csv,text/csv,.txt" onChange={handleCsvFile} className="hidden" aria-label="Upload CSV of phone numbers" />
          </div>
          <textarea
            value={recipientsText}
            onChange={(e) => setRecipientsText(e.target.value)}
            rows={4}
            placeholder={"08012345678, 08123456789\nor paste numbers separated by spaces or new lines"}
            className="w-full rounded-md border border-border px-3 py-2 font-mono text-sm"
          />
          {batches.length > 0 && (
            <div className="mt-2">
              <label className="mb-1 flex items-center gap-1 text-xs font-medium text-secondary-text">
                <Users className="h-3 w-3" /> Or pick a saved group
              </label>
              <select
                value={batchId}
                onChange={(e) => applyBatch(e.target.value)}
                className="w-full rounded-md border border-border px-3 py-2 text-sm"
              >
                <option value="">Choose a group...</option>
                {batches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name} ({b.numberCount} numbers)</option>
                ))}
              </select>
            </div>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            {count} valid number{count === 1 ? "" : "s"} (duplicates and invalid numbers are dropped, max {maxRecipients} per send).
          </p>
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label className="flex items-center gap-1 text-sm font-medium text-secondary-text">
              <FileText className="h-4 w-4" /> Message
            </label>
            <span className="text-xs text-muted-foreground">
              {message.length}/{segmentation.unicode ? 67 : 160} chars per part
            </span>
          </div>
          <textarea
            required
            value={message}
            onChange={(e) => setMessage(e.target.value.slice(0, 1000))}
            rows={4}
            placeholder="Type your message..."
            className="w-full rounded-md border border-border px-3 py-2 text-sm"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            {segmentation.parts} SMS part{segmentation.parts === 1 ? "" : "s"} x {count} recipient{count === 1 ? "" : "s"} ={" "}
            <span className="font-semibold text-secondary-text">{estimatedUnits} unit{estimatedUnits === 1 ? "" : "s"}</span>
            {segmentation.unicode ? " (unicode, 70/67 chars)" : " (standard, 160/153 chars)"}
          </p>
        </div>

        <div className="rounded-md border border-border bg-muted/40 p-3 text-sm">
          <div className="flex items-center justify-between">
            <span className="text-secondary-text">Estimated cost</span>
            <span className="font-heading font-bold text-secondary-text">
              {count > 0 && estimatedUnits > 0 ? formatNaira(totalKobo) : "-"}
            </span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {formatNaira(pricePerUnitKobo)} per SMS unit. If the network reports different units, our team reviews the charge before adjusting anything.
          </p>
        </div>

        <div>
          <label className="mb-2 block text-sm font-medium text-secondary-text dark:text-foreground">Transaction PIN</label>
          <PinKeypad value={pin} onChange={setPin} disabled={loading} />
        </div>

        <button
          type="submit"
          disabled={loading || count === 0 || !message.trim() || !sender.trim() || pin.length !== 4}
          className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {loading ? "Sending..." : count > 0 ? `Send to ${count} number${count === 1 ? "" : "s"}` : "Send SMS"}
        </button>
      </form>

      <PurchaseReviewDialog
        open={reviewOpen}
        title="Review bulk SMS"
        description="Check the sender, recipient count, and estimated cost before continuing. Units are reconciled after the send."
        rows={[
          { label: "Sender", value: sender.trim() },
          { label: "Recipients", value: `${count} number${count === 1 ? "" : "s"}` },
          { label: "Message", value: message.trim() ? `${message.trim().slice(0, 60)}${message.trim().length > 60 ? "..." : ""}` : "Not provided" },
          { label: "SMS parts", value: String(segmentation.parts) },
          { label: "Estimated units", value: String(estimatedUnits) },
          { label: "Estimated cost", value: count > 0 && estimatedUnits > 0 ? formatNaira(totalKobo) : "-" },
        ]}
        confirmLabel="Send now"
        loading={loading}
        onConfirm={confirmPurchaseReview}
        onCancel={() => setReviewOpen(false)}
      />

      {orders.length > 0 && (
        <div className="mt-8">
          <h2 className="mb-3 text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">Recent sends</h2>
          <div className="space-y-2">
            {orders.slice(0, 10).map((order) => (
              <div key={order.id} className="rounded-lg border border-border bg-card p-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-secondary-text">
                    <MessageSquareText className="mr-1 inline h-3.5 w-3.5 text-primary" />
                    {order.sender} to {order.recipientCount} number{order.recipientCount === 1 ? "" : "s"}
                  </p>
                  {statusBadge(order.status)}
                </div>
                <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{order.message}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {order.units != null ? `${order.units} units` : `${order.estimatedUnits} units estimated`} · {formatNaira(order.chargedKobo)} · {new Date(order.createdAt.replace(" ", "T") + "Z").toLocaleString()}
                </p>
                {order.failureReason && order.status !== "success" && (
                  <p className="mt-1 text-xs text-amber-700">{order.failureReason}</p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

export default function BulkSmsPage() {
  return <BulkSmsInner />
}
