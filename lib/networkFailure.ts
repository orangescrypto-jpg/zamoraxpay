// lib/networkFailure.ts
// Shared detector for "the request never reached the server" errors.
// Used by the buy pages to decide whether a failed purchase should be
// saved to the local retry queue (lib/purchaseQueue.ts): a connectivity
// failure charged nobody, so the intent is safe to keep. Server-side
// rejections (wrong PIN, insufficient balance, provider errors) are NOT
// queued, they need the user's attention, not a blind retry.

export function isNetworkFailure(err: unknown): boolean {
  if (typeof window !== "undefined" && typeof navigator !== "undefined" && !navigator.onLine) return true
  if (err instanceof TypeError) return true // fetch() throws TypeError on network failure
  const msg = err instanceof Error ? err.message : String(err ?? "")
  return /network|failed to fetch|fetch failed|load failed|connection|timed? ?out|offline|socket/i.test(msg)
}
