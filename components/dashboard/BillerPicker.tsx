// components/dashboard/BillerPicker.tsx
// Logo tile grid for biller catalogs: cable TV providers, discos, betting
// platforms, exam boards. Dynamic catalogs can pass imageUrl per option
// (API logo / country flag) with the monogram fallback handled by BrandLogo.
// Every tile is a real button with a focus ring and full label for a11y.
"use client"

import { BrandLogo } from "@/components/dashboard/BrandLogo"
import { cn } from "@/lib/utils"

export interface BillerOption {
  value: string
  label: string
  imageUrl?: string | null
  /** Overrides the per-kind BrandLogo type (e.g. an exam board inside a disco grid). */
  logoKind?: "network" | "cable" | "disco" | "betting" | "exam" | "epin" | "esim"
}

interface BillerPickerProps {
  options: BillerOption[]
  value: string
  onChange: (value: string) => void
  logoKind?: "network" | "cable" | "disco" | "betting" | "exam" | "epin" | "esim"
  /** Grid columns: 2, 3 or 4 across. */
  columns?: 2 | 3 | 4
  ariaLabel?: string
  className?: string
  shape?: "square" | "circle"
}

export function BillerPicker({
  options,
  value,
  onChange,
  logoKind = "cable",
  columns = 3,
  ariaLabel = "Select a biller",
  className,
  shape = "square",
}: BillerPickerProps) {
  const colsClass = { 2: "grid-cols-2", 3: "grid-cols-3", 4: "grid-cols-4" }[columns]
  return (
    <div role="radiogroup" aria-label={ariaLabel} className={cn("grid gap-2", colsClass, className)}>
      {options.map((option) => {
        const selected = String(value) === option.value
        return (
          <button
            type="button"
            key={option.value}
            role="radio"
            aria-checked={selected}
            aria-label={option.label}
            onClick={() => onChange(option.value)}
            className={cn(
              "flex flex-col items-center gap-1.5 rounded-xl border px-2 py-3 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 active:scale-95 dark:focus-visible:ring-offset-card",
              selected
                ? "border-primary bg-primary/10 ring-1 ring-primary"
                : "border-border bg-card hover:border-primary/40 hover:bg-primary/[0.04]",
            )}
          >
            <BrandLogo name={option.label} kind={option.logoKind ?? logoKind} imageUrl={option.imageUrl} size={34} shape={shape} />
            <span className={cn("text-center text-[11px] font-semibold leading-tight", selected ? "text-primary" : "text-secondary-text")}>
              {option.label}
            </span>
          </button>
        )
      })}
    </div>
  )
}
