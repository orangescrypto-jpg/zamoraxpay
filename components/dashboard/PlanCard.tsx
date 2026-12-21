// components/dashboard/PlanCard.tsx
// Plan card for the redesigned buy pages: big bold size, validity chip,
// price, category tag and a computed "Best value" badge (lowest price per
// GB in the visible set). Purely presentational - selection stays in the
// page state, and the card is a button with a focus ring.
// Layout is built for ~110px wide cards on a phone: the size is the large
// headline, the validity (days) sits on its own chip row so it never wraps
// mid phrase, and the price is a single non wrapping line at the bottom.
// Chips (validity, category, best value) are inline, never absolutely
// positioned, so the scroll container can no longer clip them.
"use client"

import { Clock } from "lucide-react"
import { cn } from "@/lib/utils"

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

// Whole-naira prices drop the ".00" so long prices like 30,005.00 stay on one
// line inside a narrow two-column phone card.
function formatPlanPrice(kobo: number): string {
  const naira = kobo / 100
  return `₦${naira.toLocaleString("en-NG", {
    minimumFractionDigits: Number.isInteger(naira) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`
}

// Labels like "38GB - 30 days" repeat the validity that the chip already
// shows, and wrapped badly ("38GB - 30 / days") on narrow cards. When a
// validity chip is present, strip that segment from the title.
function displayTitle(label: string, validity?: string | null): string {
  if (!validity) return label
  const segment = ` - ${validity}`
  return label.includes(segment) ? label.replace(segment, "") : label
}

export function PlanCard({ plan, selected, isBestValue, onSelect }: PlanCardProps) {
  const title = displayTitle(plan.label, plan.validity)

  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={() => onSelect(plan.planCode)}
      disabled={plan.disabled}
      className={cn(
        "relative flex min-w-0 flex-col justify-between gap-2 rounded-xl border p-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 active:scale-[0.98] disabled:opacity-50 sm:p-3 dark:focus-visible:ring-offset-card",
        selected
          ? "border-primary bg-primary/10 ring-1 ring-primary"
          : "border-border bg-card hover:border-primary/40 hover:bg-primary/[0.04]",
      )}
    >
      <span className="flex min-w-0 flex-col gap-1.5">
        <span className="break-words text-lg font-extrabold leading-tight text-secondary-text sm:text-xl">
          {title}
        </span>
        <span className="flex flex-wrap items-center gap-1">
          {plan.validity && (
            <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary">
              <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
              {plan.validity}
            </span>
          )}
          {plan.category && (
            <span className="whitespace-nowrap rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold text-secondary-text">
              {plan.category}
            </span>
          )}
          {isBestValue && (
            <span className="whitespace-nowrap rounded-full bg-emerald-600 px-2 py-0.5 text-[11px] font-bold text-white">
              Best value
            </span>
          )}
        </span>
      </span>
      <span className="whitespace-nowrap font-heading text-base font-bold tabular-nums text-primary sm:text-lg">
        {formatPlanPrice(plan.priceKobo)}
      </span>
    </button>
  )
}
