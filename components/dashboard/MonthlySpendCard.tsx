// components/dashboard/MonthlySpendCard.tsx
// RETENTION FEATURE (localStorage only): monthly spend summary + budget
// alert, shown on the Activity (history) page. Reads the local quick-buy
// log (airtime/data purchases recorded with their charged amount) and a
// locally stored monthly budget. Deliberately an estimate: the log is
// per-device and capped, the history remains the source of truth.
"use client"

import { useEffect, useState } from "react"
import { formatNaira } from "@/lib/utils"
import { setMonthlyBudgetNaira, getSpendSummary } from "@/lib/spendTracker"

export default function MonthlySpendCard({ className = "" }: { className?: string }) {
  const [summary, setSummary] = useState<SpendSummaryState>({ monthSpendKobo: 0, budgetNaira: null, budgetExceeded: false, budgetApproaching: false })
  const [budgetInput, setBudgetInput] = useState("")
  const [editingBudget, setEditingBudget] = useState(false)

  function refresh() {
    setSummary(getSpendSummary())
  }

  useEffect(() => {
    refresh()
    // Re-read when another tab changes the shared keys.
    const onStorage = (e: StorageEvent) => {
      if (e.key == null || e.key.includes("quick-buy") || e.key.includes("monthly-budget")) refresh()
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [])

  function saveBudget() {
    const parsed = Number.parseFloat(budgetInput)
    setMonthlyBudgetNaira(Number.isFinite(parsed) ? parsed : null)
    setEditingBudget(false)
    setBudgetInput("")
    refresh()
  }

  const spentNaira = summary.monthSpendKobo / 100
  const progress = summary.budgetNaira ? Math.min(1, spentNaira / summary.budgetNaira) : null

  return (
    <div className={`rounded-xl border border-border bg-card p-4 shadow-soft ${className}`}>
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">This month&apos;s spend</p>
          <p className="mt-1 text-2xl font-heading font-bold text-secondary-text dark:text-foreground">
            {formatNaira(summary.monthSpendKobo)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Airtime and data bought on this device. Your full history has the exact records.
          </p>
        </div>
        {summary.budgetNaira == null && !editingBudget && (
          <button
            type="button"
            onClick={() => {
              setBudgetInput("")
              setEditingBudget(true)
            }}
            className="shrink-0 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-primary"
          >
            Set a budget
          </button>
        )}
      </div>

      {editingBudget && (
        <div className="mt-3 flex items-center gap-2">
          <label className="text-xs text-muted-foreground" htmlFor="monthly-budget-input">Monthly budget (₦)</label>
          <input
            id="monthly-budget-input"
            type="number"
            min={100}
            inputMode="numeric"
            value={budgetInput}
            onChange={(e) => setBudgetInput(e.target.value)}
            placeholder="5000"
            className="w-24 rounded-md border border-border px-2 py-1.5 text-sm"
          />
          <button
            type="button"
            onClick={saveBudget}
            className="rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground"
          >
            Save
          </button>
          <button
            type="button"
            onClick={() => setEditingBudget(false)}
            className="rounded-md border border-border px-2 py-1.5 text-xs text-muted-foreground"
          >
            Cancel
          </button>
        </div>
      )}

      {summary.budgetNaira != null && !editingBudget && (
        <div className="mt-3">
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">
              Budget {formatNaira(summary.budgetNaira * 100)}
            </span>
            <button
              type="button"
              onClick={() => {
                setBudgetInput(String(summary.budgetNaira))
                setEditingBudget(true)
              }}
              className="font-medium text-primary underline underline-offset-2"
            >
              Edit
            </button>
          </div>
          <div
            className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round((progress ?? 0) * 100)}
            aria-label="Budget usage"
          >
            <div
              className={`h-full rounded-full transition-all ${summary.budgetExceeded ? "bg-destructive" : summary.budgetApproaching ? "bg-amber-500" : "bg-primary"}`}
              style={{ width: `${Math.round((progress ?? 0) * 100)}%` }}
            />
          </div>
          {summary.budgetExceeded && (
            <p className="mt-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive">
              You&apos;ve gone past your {formatNaira(summary.budgetNaira * 100)} monthly budget. Plan data purchases might help you stretch the rest of the month.
            </p>
          )}
          {summary.budgetApproaching && (
            <p className="mt-2 rounded-lg bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-800 dark:text-amber-200">
              You&apos;re close to your {formatNaira(summary.budgetNaira * 100)} monthly budget.
            </p>
          )}
        </div>
      )}
    </div>
  )
}

type SpendSummaryState = ReturnType<typeof getSpendSummary>
