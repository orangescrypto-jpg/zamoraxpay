// components/shared/PurchaseRetryBanner.tsx
// RETENTION FEATURE (localStorage only): shows purchases that failed
// for connectivity reasons and were saved for retry (see
// lib/purchaseQueue.ts). Resuming deep-links to the service page with
// the form prefilled; nothing is ever re-submitted automatically.
"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { getQueuedPurchases, removeQueuedPurchase, type QueuedPurchase } from "@/lib/purchaseQueue"
import { formatNaira } from "@/lib/utils"

export const PURCHASE_QUEUE_CHANGED_EVENT = "zamoraxpay:purchase-queue-changed"

/** Re-renders every mounted banner after the queue changes. */
export function notifyPurchaseQueueChanged(): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new Event(PURCHASE_QUEUE_CHANGED_EVENT))
}

function describePurchase(p: QueuedPurchase): string {
  const parts: string[] = []
  if (p.planLabel) parts.push(p.planLabel)
  else if (p.networkOrBiller) parts.push(p.networkOrBiller)
  if (p.amountKobo) parts.push(formatNaira(p.amountKobo))
  if (p.recipient) parts.push(`for ${p.recipient}`)
  return parts.join(" · ") || p.serviceType
}

export default function PurchaseRetryBanner({ className = "" }: { className?: string }) {
  const [items, setItems] = useState<QueuedPurchase[]>([])

  const refresh = useCallback(() => setItems(getQueuedPurchases()), [])

  useEffect(() => {
    refresh()
    window.addEventListener(PURCHASE_QUEUE_CHANGED_EVENT, refresh)
    window.addEventListener("storage", refresh)
    return () => {
      window.removeEventListener(PURCHASE_QUEUE_CHANGED_EVENT, refresh)
      window.removeEventListener("storage", refresh)
    }
  }, [refresh])

  if (items.length === 0) return null

  return (
    <div
      className={`mb-4 rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-900/60 dark:bg-amber-950/30 ${className}`}
      role="status"
    >
      <p className="text-sm font-semibold text-amber-900 dark:text-amber-100">
        Saved purchase{items.length === 1 ? "" : "s"} to retry ({items.length})
      </p>
      <p className="mt-0.5 text-xs text-amber-800 dark:text-amber-200">
        These failed because of your connection. Nothing was charged, the network and number are saved so you can pick up where you stopped.
      </p>
      <ul className="mt-3 space-y-2">
        {items.map((p) => (
          <li key={p.id} className="flex items-center justify-between gap-2 rounded-lg bg-background/60 px-3 py-2">
            <span className="min-w-0 flex-1 truncate text-sm text-secondary-text dark:text-foreground">
              {describePurchase(p)}
            </span>
            <span className="flex shrink-0 items-center gap-2">
              <Link
                href={p.href}
                onClick={() => {
                  removeQueuedPurchase(p.id)
                  notifyPurchaseQueueChanged()
                }}
                className="rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground"
              >
                Resume
              </Link>
              <button
                type="button"
                onClick={() => {
                  removeQueuedPurchase(p.id)
                  notifyPurchaseQueueChanged()
                }}
                className="rounded-md border border-border px-2 py-1.5 text-xs text-muted-foreground hover:text-secondary-text"
                aria-label={`Dismiss saved ${p.serviceType} purchase`}
              >
                Dismiss
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
