// lib/spendTracker.ts
// RETENTION FEATURE (localStorage only): monthly spend tracking.
//
// Derives "how much did I spend on airtime/data this month" from the
// local quick-buy log (see lib/quickBuyStore.ts, which now records the
// charged amount with every purchase). A monthly budget can be set
// locally; the tracker reports the total, the budget progress and
// whether the budget was exceeded so the Activity page can show a
// gentle alert.
//
// Deliberately local-only and approximation-only: the log covers the
// last 200 purchases on THIS device, so treat the number as a helpful
// estimate, not an accounting record. The transaction history remains
// the source of truth.

import { getJSON, setJSON, remove, storageKey } from "./storage"
import { getQuickBuyEntries } from "./quickBuyStore"

const BUDGET_KEY = storageKey("monthly-budget")
const BUDGET_TTL_MS = 365 * 24 * 60 * 60 * 1000 // 1 year

export function getMonthlyBudgetNaira(): number | null {
  const value = getJSON<{ budgetNaira?: number } | null>(BUDGET_KEY, null)
  const n = Number(value?.budgetNaira)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** Persists the monthly budget (naira). Pass 0/null to remove it. */
export function setMonthlyBudgetNaira(budgetNaira: number | null): void {
  if (budgetNaira == null || !Number.isFinite(budgetNaira) || budgetNaira <= 0) {
    remove(BUDGET_KEY)
    return
  }
  setJSON(BUDGET_KEY, { budgetNaira: Math.round(budgetNaira) }, BUDGET_TTL_MS)
}

/**
 * Sums the kobo amounts of quick-buy log entries recorded in the
 * current calendar month (entries without an amount are skipped).
 */
export function getMonthSpendKobo(): number {
  const now = new Date()
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  let totalKobo = 0
  for (const entry of getQuickBuyEntries()) {
    const at = Date.parse(entry.createdAt)
    if (Number.isFinite(at) && at >= monthStart) totalKobo += entry.amountKobo ?? 0
  }
  return totalKobo
}

export interface SpendSummary {
  monthSpendKobo: number
  budgetNaira: number | null
  budgetExceeded: boolean
  budgetApproaching: boolean
}

export function getSpendSummary(): SpendSummary {
  const monthSpendKobo = getMonthSpendKobo()
  const budgetNaira = getMonthlyBudgetNaira()
  const spentNaira = monthSpendKobo / 100
  return {
    monthSpendKobo,
    budgetNaira,
    budgetExceeded: budgetNaira != null && spentNaira > budgetNaira,
    budgetApproaching: budgetNaira != null && spentNaira > budgetNaira * 0.8 && spentNaira <= budgetNaira,
  }
}
