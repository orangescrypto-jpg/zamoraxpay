// components/dashboard/GiftMessageField.tsx
"use client"
// RETENTION FEATURE — data/airtime gifting. A purchase for someone
// else's number can carry an optional gift message: it is stored on the
// order (vtu_orders.gift_message), shown as a 🎁 badge in history and
// on the transaction detail page, and the success banner offers a
// one-tap "notify the recipient" share. Removing this component, the
// flag gates on the service pages, and the giftMessage plumbing in
// purchaseFlow/vtuOrders + the data_gifting feature flag removes the
// whole feature.

import { Gift, Share2, Check } from "lucide-react"
import { useState } from "react"

export const GIFT_MESSAGE_MAX = 140

interface GiftMessageFieldProps {
  isGift: boolean
  onIsGiftChange: (value: boolean) => void
  message: string
  onMessageChange: (value: string) => void
  disabled?: boolean
}

export function GiftMessageField({ isGift, onIsGiftChange, message, onMessageChange, disabled }: GiftMessageFieldProps) {
  return (
    <div className="rounded-xl border border-border bg-card p-3">
      <label className="flex cursor-pointer items-start gap-2.5">
        <input
          type="checkbox"
          checked={isGift}
          onChange={(e) => onIsGiftChange(e.target.checked)}
          disabled={disabled}
          className="mt-0.5 h-4 w-4 shrink-0"
        />
        <span className="min-w-0">
          <span className="flex items-center gap-1.5 text-sm font-medium text-secondary">
            <Gift className="h-4 w-4 text-pink-500" />
            Send as a gift
          </span>
          <span className="mt-0.5 block text-xs text-muted-foreground">
            Attach a short message your recipient sees when you share the gift notification.
          </span>
        </span>
      </label>
      {isGift && (
        <div className="mt-2.5">
          <textarea
            value={message}
            onChange={(e) => onMessageChange(e.target.value.slice(0, GIFT_MESSAGE_MAX))}
            maxLength={GIFT_MESSAGE_MAX}
            rows={2}
            disabled={disabled}
            placeholder="e.g. Happy birthday! Enjoy this data on me 🎉"
            aria-label="Gift message"
            className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
          />
          <p className="mt-1 text-right text-[11px] text-muted-foreground">
            {message.length}/{GIFT_MESSAGE_MAX}
          </p>
        </div>
      )}
    </div>
  )
}

/** The text a shared gift notification carries. */
export function giftShareText(params: {
  serviceLabel: string
  amountText: string
  senderName?: string | null
  message?: string | null
}): string {
  const from = params.senderName?.trim() ? params.senderName.trim() : "someone special"
  const lines = [
    `🎁 ${from} sent you a ${params.serviceLabel} gift worth ${params.amountText} on ZamoraxPay!`,
  ]
  if (params.message?.trim()) lines.push(`"${params.message.trim()}"`)
  lines.push("Airtime & data delivered instantly with ZamoraxPay.")
  return lines.join("\n")
}

/**
 * One-tap "notify the recipient" share for a completed gift. Uses the
 * Web Share API when available (WhatsApp/SMS/app picker), otherwise
 * falls back to copying the message.
 */
export function GiftShareButton(props: { shareText: string }) {
  const [copied, setCopied] = useState(false)

  async function share() {
    if (navigator.share) {
      try {
        await navigator.share({ title: "You've received a gift 🎁", text: props.shareText })
        return
      } catch {
        // User closed the share sheet — treat as cancel, stay quiet.
        return
      }
    }
    try {
      await navigator.clipboard?.writeText(props.shareText)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {}
  }

  return (
    <button
      type="button"
      onClick={() => void share()}
      className="mt-2 inline-flex items-center gap-1.5 rounded-xl bg-pink-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:opacity-90"
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Share2 className="h-3.5 w-3.5" />}
      {copied ? "Copied - paste it to them!" : "Notify the recipient 🎁"}
    </button>
  )
}
