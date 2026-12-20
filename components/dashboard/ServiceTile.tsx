// components/dashboard/ServiceTile.tsx
// Coloured icon tile used on the dashboard home and /dashboard/services
// grid: gradient background per service (deterministic from the service
// key), lucide icon, optional label. Mobile-first, works in dark mode.
"use client"

import type { LucideIcon } from "lucide-react"
import { cn } from "@/lib/utils"

const GRADIENTS: Record<string, string> = {
  airtime: "from-sky-500 to-blue-600",
  data: "from-indigo-500 to-violet-600",
  electricity: "from-amber-400 to-orange-600",
  cable: "from-cyan-500 to-sky-700",
  betting: "from-emerald-500 to-green-700",
  "exam-pin": "from-rose-500 to-pink-600",
  epin: "from-fuchsia-500 to-purple-700",
  "international-topup": "from-teal-500 to-cyan-700",
  "bulk-airtime": "from-blue-500 to-indigo-700",
  "bulk-data": "from-violet-500 to-purple-700",
  "bulk-sms": "from-blue-600 to-cyan-600",
  esim: "from-purple-500 to-indigo-700",
  "airtime-to-cash": "from-lime-500 to-emerald-700",
  "bulk-groups": "from-slate-500 to-slate-700",
  "scheduled-bills": "from-stone-500 to-neutral-700",
  default: "from-primary to-secondary",
}

export function serviceGradient(key: string): string {
  return GRADIENTS[key] ?? GRADIENTS.default
}

interface ServiceTileProps {
  icon: LucideIcon
  serviceKey: string
  size?: "sm" | "md" | "lg"
  className?: string
}

export function ServiceTile({ icon: Icon, serviceKey, size = "md", className }: ServiceTileProps) {
  const box = { sm: "h-9 w-9", md: "h-11 w-11", lg: "h-12 w-12" }[size]
  const glyph = { sm: "h-4 w-4", md: "h-5 w-5", lg: "h-6 w-6" }[size]
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-xl bg-gradient-to-br text-white shadow-sm",
        serviceGradient(serviceKey),
        box,
        className,
      )}
    >
      <Icon className={glyph} />
    </span>
  )
}
