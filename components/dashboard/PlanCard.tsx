// components/dashboard/PlanCard.tsx
// Plan card for the redesigned buy pages: big bold size, validity chip,
// price, category tag and a computed "Best value" badge (lowest price per
// GB in the visible set). Purely presentational - selection stays in the
// page state, and the card is a button with a focus ring.
"use client"

import { cn } from "@/lib/utils"
import { formatNaira } from "@/lib/utils"

export interface PlanCardModel {
  planCode: string
  label: string
  priceKobo: number
  /** MB, when the plan encodes a size (data plans). Used for price-per-GB. */
  sizeMb?: number | null
  /** Validity chip text, e.g. "1 day", "30 days". */
  validity?: string | null
  /** Category tag, e.g. "Awoof", "SME", "DStv Padi". */
  category?: string | null
  disabled?: boolean
}

interface PlanCardProps {
  plan: PlanCardModel
  selected: boolean
  isBestValue?: boolean
  onSelect: (planCode: string) => void
}

export function bestValueCodeAmong(plans: PlanCardModel[]): string | null {
  const withSize = plans.filter((p) => p.sizeMb && p.sizeMb > 0 && p.priceKobo > 0)
  if (withSize.length < 2) return null
  let best = withSize[0]
  for (const plan of withSize.slice(1)) {
    if (plan.priceKobo / plan.sizeMb! < best.priceKobo / best.sizeMb!) best = plan
  }
  return best.planCode
}

export function PlanCard({ plan, selected, isBestValue, onSelect }: PlanCardProps) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={() => onSelect(plan.planCode)}
      disabled={plan.disabled}
      className={cn(
        "relative flex flex-col gap-1 rounded-xl border p-3 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 active:scale-[0.98] disabled:opacity-50 dark:focus-visible:ring-offset-card",
        selected
          ? "border-primary bg-primary/10 ring-1 ring-primary"
          : "border-border bg-card hover:border-primary/40 hover:bg-primary/[0.04]",
      )}
    >
      {isBestValue && (
        <span className="absolute -top-2 right-2 rounded-full bg-emerald-600 px-2 py-0.5 text-[10px] font-bold text-white shadow-sm">
          Best value
        </span>
      )}
      <span className="flex items-start justify-between gap-2">
        <span className="text-base font-bold leading-tight text-secondary-text">{plan.label}</span>
        {plan.category && (
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-semibold text-secondary-text">
            {plan.category}
          </span>
        )}
      </span>
      <span className="flex items-center gap-2">
        <span className="text-lg font-heading font-bold text-primary">{formatNaira(plan.priceKobo)}</span>
        {plan.validity && (
          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary">
            {plan.validity}
          </span>
        )}
      </span>
    </button>
  )
}
