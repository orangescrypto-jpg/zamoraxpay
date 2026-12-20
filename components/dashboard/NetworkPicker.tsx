// components/dashboard/NetworkPicker.tsx
// Large logo tiles for picking MTN / Airtel / Glo / 9mobile (Phase 10).
// Replaces the text-only grid buttons on airtime/data/epin/bulk pages.
// Buttons (not divs) with focus-visible rings, aria-checked state, and the
// brand logo + label so it works without colour vision.
"use client"

import { BrandLogo } from "@/components/dashboard/BrandLogo"
import { cn } from "@/lib/utils"
import type { NetworkName } from "@/lib/networkDetect"

const NETWORK_OPTIONS: NetworkName[] = ["MTN", "Airtel", "Glo", "9mobile"]

interface NetworkPickerProps {
  value: NetworkName | string
  onChange: (network: NetworkName) => void
  /** Compact tiles inline with the form (default) vs a full-width grid. */
  className?: string
  ariaLabel?: string
}

export function NetworkPicker({ value, onChange, className, ariaLabel = "Network" }: NetworkPickerProps) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className={cn("grid grid-cols-4 gap-2", className)}>
      {NETWORK_OPTIONS.map((network) => {
        const selected = String(value) === network
        return (
          <button
            type="button"
            key={network}
            role="radio"
            aria-checked={selected}
            aria-label={`${network} network`}
            onClick={() => onChange(network)}
            className={cn(
              "flex flex-col items-center gap-1.5 rounded-xl border px-2 py-3 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 active:scale-95 dark:focus-visible:ring-offset-card",
              selected
                ? "border-primary bg-primary/10 ring-1 ring-primary"
                : "border-border bg-card hover:border-primary/40 hover:bg-primary/[0.04]",
            )}
          >
            <BrandLogo name={network} size={34} />
            <span className={cn("text-[11px] font-semibold leading-tight", selected ? "text-primary" : "text-secondary-text")}>
              {network}
            </span>
          </button>
        )
      })}
    </div>
  )
}
