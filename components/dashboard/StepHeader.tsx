// components/dashboard/StepHeader.tsx
// Small step indicator used at the top of redesigned checkout flows
// (e.g. eSIM: Country -> Package -> Pay; Bulk SMS: Compose -> Review).
"use client"

import { cn } from "@/lib/utils"

interface StepHeaderProps {
  steps: string[]
  current: number // 0-based
  className?: string
}

export function StepHeader({ steps, current, className }: StepHeaderProps) {
  return (
    <ol className={cn("mb-4 grid gap-1.5 rounded-xl bg-muted/70 p-1.5", className)} style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
      {steps.map((step, index) => {
        const state = index < current ? "done" : index === current ? "active" : "todo"
        return (
          <li
            key={step}
            aria-current={state === "active" ? "step" : undefined}
            className={cn(
              "flex min-w-0 flex-col items-center gap-1 rounded-lg bg-card px-1.5 py-2 text-center text-[11px] font-medium leading-tight shadow-sm",
              state === "active" ? "text-primary" : state === "done" ? "text-secondary-text" : "text-muted-foreground",
            )}
          >
            <span
              className={cn(
                "flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold",
                state === "active" ? "bg-primary text-primary-foreground" : "bg-primary/10 text-primary",
              )}
            >
              {index + 1}
            </span>
            <span className="whitespace-normal break-words">{step}</span>
          </li>
        )
      })}
    </ol>
  )
}
