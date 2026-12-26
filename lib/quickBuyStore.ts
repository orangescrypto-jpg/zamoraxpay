// lib/quickBuyStore.ts
// RETENTION FEATURE: quick-buy, local version. Each device keeps its own
// log of successful airtime/data purchases in localStorage and the
// dashboard derives the "Quick buy" cards from that log, grouped by
// (service, network/biller, recipient) with a times-bought count and a
// last-used timestamp - the same shape the old server-side query
// produced, so the dashboard rendering code and beneficiaryBuyHref()
// did not need to change.
//
// This is deliberately per-device: a purchase made on one phone does not
// show up as a quick-buy card on another device signed into the same
// account. Call recordQuickBuy() right after a purchase succeeds.

const KEY = "zamoraxpay:quick-buy-log"
const MAX_LOG_ENTRIES = 200
const MAX_CARDS = 6

export interface QuickBuyEntry {
  serviceType: string
  networkOrBiller: string
  recipient: string
  createdAt: string
  /** Charged amount in kobo (retention feature: monthly spend tracker). */
  amountKobo?: number
}

export interface QuickBuyRecipient {
  serviceType: string
  networkOrBiller: string
  recipient: string
  times: number
  lastAt: string
}

function readLog(): QuickBuyEntry[] {
  if (typeof window === "undefined") return []
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "[]")
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (e): e is QuickBuyEntry =>
        e && typeof e.serviceType === "string" && typeof e.networkOrBiller === "string" &&
        typeof e.recipient === "string" && typeof e.createdAt === "string",
    )
  } catch {
    return []
  }
}

function writeLog(entries: QuickBuyEntry[]) {
  if (typeof window === "undefined") return
  try {
    localStorage.setItem(KEY, JSON.stringify(entries.slice(0, MAX_LOG_ENTRIES)))
  } catch {}
}

/** Call right after a purchase succeeds (service_type "airtime" or "data"). */
export function recordQuickBuy(entry: {
  serviceType: string
  networkOrBiller: string
  recipient: string
  amountKobo?: number
}) {
  if (typeof window === "undefined") return
  const recipient = entry.recipient.trim()
  if (!recipient) return
  const next: QuickBuyEntry = {
    ...entry,
    recipient,
    // Only keep a sane positive amount; older log entries simply have
    // no amount and the spend tracker skips them.
    amountKobo: entry.amountKobo != null && Number.isFinite(entry.amountKobo) && entry.amountKobo > 0
      ? Math.round(entry.amountKobo)
      : undefined,
    createdAt: new Date().toISOString(),
  }
  writeLog([next, ...readLog()])
}

/** Raw log entries, newest first (used by the monthly spend tracker). */
export function getQuickBuyEntries(): QuickBuyEntry[] {
  return readLog()
}

/** Derives the grouped, sorted Quick Buy cards from the local log. */
export function getQuickBuyRecipients(): QuickBuyRecipient[] {
  const log = readLog()
  const groups = new Map<string, QuickBuyRecipient>()
  for (const entry of log) {
    const key = `${entry.serviceType}:${entry.networkOrBiller}:${entry.recipient}`
    const existing = groups.get(key)
    if (existing) {
      existing.times += 1
      if (entry.createdAt > existing.lastAt) existing.lastAt = entry.createdAt
    } else {
      groups.set(key, {
        serviceType: entry.serviceType,
        networkOrBiller: entry.networkOrBiller,
        recipient: entry.recipient,
        times: 1,
        lastAt: entry.createdAt,
      })
    }
  }
  return Array.from(groups.values())
    .sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0))
    .slice(0, MAX_CARDS)
}
