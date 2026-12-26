// lib/purchaseDraft.ts
// RETENTION FEATURE (localStorage only): purchase draft/resume.
//
// Every buy page (data, airtime) silently saves the non-sensitive part
// of a half-filled form (network, recipient, plan, amount) to
// localStorage. When the user comes back to the page, a small banner
// offers to restore the draft instead of starting over. The draft is
// cleared automatically once the purchase succeeds.
//
// Deliberately NOT saved: the transaction PIN, promo state, or anything
// sensitive. Only prefill convenience fields. Entries expire after 7
// days via the storage.ts TTL envelope.

import { getJSON, setJSON, remove, storageKey } from "./storage"

export interface PurchaseDraft {
  serviceType: string
  networkOrBiller?: string
  /** Recipient phone number (normalized). */
  phone?: string
  /** Airtime amount as the raw input string (naira), e.g. "500". */
  amount?: string
  /** Data plan variant code (applied once plans load). */
  planCode?: string
  planLabel?: string
  category?: string
  bucket?: string
  updatedAt: number
}

const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7 days

function draftKey(serviceType: string): string {
  return storageKey(`purchase-draft:${serviceType}`)
}

/** Saves (or overwrites) the draft for a service. Strips unknown fields. */
export function savePurchaseDraft(draft: Omit<PurchaseDraft, "updatedAt">): void {
  if (typeof window === "undefined") return
  const clean: PurchaseDraft = {
    serviceType: draft.serviceType,
    networkOrBiller: draft.networkOrBiller,
    phone: draft.phone,
    amount: draft.amount,
    planCode: draft.planCode,
    planLabel: draft.planLabel,
    category: draft.category,
    bucket: draft.bucket,
    updatedAt: Date.now(),
  }
  // Only keep a draft worth resuming: a recipient or a plan/amount.
  if (!clean.phone && !clean.planCode && !clean.amount) return
  setJSON(draftKey(clean.serviceType), clean, DRAFT_TTL_MS)
}

export function loadPurchaseDraft(serviceType: string): PurchaseDraft | null {
  const draft = getJSON<PurchaseDraft | null>(draftKey(serviceType), null)
  if (!draft || typeof draft !== "object" || draft.serviceType !== serviceType) return null
  return draft
}

/** Call right after a purchase succeeds (or when the user discards). */
export function clearPurchaseDraft(serviceType: string): void {
  remove(draftKey(serviceType))
}
