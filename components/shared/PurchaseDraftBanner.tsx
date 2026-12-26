// components/shared/PurchaseDraftBanner.tsx
// RETENTION FEATURE (localStorage only): "continue your last purchase"
// banner. The buy pages save a draft of a half-filled form (see
// lib/purchaseDraft.ts); this banner offers to restore it. The page
// owns applying the draft (each service has its own setters) and
// clearing it on success.
"use client"

import type { PurchaseDraft } from "@/lib/purchaseDraft"

export default function PurchaseDraftBanner({
  draft,
  summary,
  onApply,
  onDiscard,
  className = "",
}: {
  draft: PurchaseDraft
  summary: string
  onApply: () => void
  onDiscard: () => void
  className?: string
}) {
  return (
    <div
      className={`mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/30 bg-primary/5 p-4 ${className}`}
      role="status"
    >
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-secondary-text dark:text-foreground">Continue your last purchase?</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {summary} · saved {formatSavedAt(draft.updatedAt)}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onApply}
          className="rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground"
        >
          Resume
        </button>
        <button
          type="button"
          onClick={onDiscard}
          className="rounded-md border border-border px-2 py-1.5 text-xs text-muted-foreground hover:text-secondary-text"
        >
          Start over
        </button>
      </div>
    </div>
  )
}

function formatSavedAt(updatedAt: number): string {
  try {
    const mins = Math.max(0, Math.round((Date.now() - updatedAt) / 60000))
    if (mins < 1) return "just now"
    if (mins < 60) return `${mins} min${mins === 1 ? "" : "s"} ago`
    const hours = Math.round(mins / 60)
    if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`
    const days = Math.round(hours / 24)
    return `${days} day${days === 1 ? "" : "s"} ago`
  } catch {
    return "earlier"
  }
}
