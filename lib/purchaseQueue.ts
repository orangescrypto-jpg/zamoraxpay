// lib/purchaseQueue.ts
// RETENTION FEATURE (localStorage only): failed-purchase retry queue.
//
// When a purchase fails because of the network (request never reached
// the server, offline, timeout), the intent is saved here instead of
// being lost. The buy pages and the dashboard show a "Saved purchases
// to retry" banner; resuming deep-links back to the service page with
// the form prefilled. Retry is always user-initiated: nothing here ever
// re-submits a purchase on its own, because a silent money movement is
// never acceptable.
//
// Entries are capped at 5 and expire after 14 days via the storage.ts
// TTL envelope.

import { getJSON, setJSON, remove, storageKey } from "./storage"

export interface QueuedPurchase {
  /** Stable identity for dedupe: service + network + recipient + plan. */
  id: string
  serviceType: string
  networkOrBiller?: string
  recipient?: string
  planLabel?: string
  amountKobo?: number
  /** Deep link that prefills the form (existing ?network=&phone= contract). */
  href: string
  createdAt: string
}

const QUEUE_KEY = storageKey("purchase-queue")
const MAX_ENTRIES = 5
const QUEUE_TTL_MS = 14 * 24 * 60 * 60 * 1000 // 14 days

function readQueue(): QueuedPurchase[] {
  const list = getJSON<QueuedPurchase[]>(QUEUE_KEY, [])
  return Array.isArray(list) ? list.filter((e) => e && typeof e.id === "string" && typeof e.href === "string") : []
}

function writeQueue(list: QueuedPurchase[]): void {
  setJSON(QUEUE_KEY, list.slice(0, MAX_ENTRIES), QUEUE_TTL_MS)
}

/**
 * Saves a failed-purchase intent for later retry. Re-queuing the same
 * intent (same service/network/recipient/plan) refreshes it and moves
 * it to the front instead of duplicating. Returns the queue size.
 */
export function queueFailedPurchase(
  entry: Omit<QueuedPurchase, "id" | "createdAt"> & { id?: string },
): number {
  if (typeof window === "undefined") return 0
  const id =
    entry.id ??
    [entry.serviceType, entry.networkOrBiller ?? "", entry.recipient ?? "", entry.planLabel ?? ""].join(":")
  const next: QueuedPurchase = { ...entry, id, createdAt: new Date().toISOString() }
  const rest = readQueue().filter((e) => e.id !== id)
  writeQueue([next, ...rest])
  return Math.min(rest.length + 1, MAX_ENTRIES)
}

export function getQueuedPurchases(): QueuedPurchase[] {
  return readQueue()
}

export function removeQueuedPurchase(id: string): QueuedPurchase[] {
  const rest = readQueue().filter((e) => e.id !== id)
  if (rest.length === 0) remove(QUEUE_KEY)
  else writeQueue(rest)
  return rest
}

export function countQueuedPurchases(): number {
  return readQueue().length
}
