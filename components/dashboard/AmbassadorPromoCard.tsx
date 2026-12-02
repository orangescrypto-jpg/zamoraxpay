// components/dashboard/AmbassadorPromoCard.tsx
//
// Dashboard card prompting NON-ambassadors to apply for the Ambassador
// Program (sibling to ReferralPromoCard, rendered right beside it on
// the dashboard). Reads GET /api/ambassador via the shared cached-fetch
// hook (long TTL: application status changes rarely). Renders nothing
// while loading, for pending/approved/suspended ambassadors (they see
// their status on /ambassador/apply or /ambassador/dashboard instead),
// or while the ambassador_program feature flag is off. Like its
// sibling, it fails silent: a secondary card must never break the
// dashboard.

"use client"

import Link from "next/link"
import { BadgeCheck, ArrowRight } from "lucide-react"
import { useAuthCachedFetch } from "@/hooks/useCachedFetch"

interface AmbassadorStatusPayload {
  programEnabled: boolean
  status: "none" | "pending" | "approved" | "rejected" | "suspended"
}

export function AmbassadorPromoCard() {
  const { data } = useAuthCachedFetch<AmbassadorStatusPayload | null>("/api/ambassador", {
    storageKey: "dashboard-ambassador",
    ttlMs: 300_000, // application status rarely changes; 5 min is plenty
    fallback: null,
  })

  const showCta = Boolean(data?.programEnabled) && (data?.status === "none" || data?.status === "rejected")
  if (!showCta) return null

  return (
    <Link
      href="/ambassador/apply"
      className="group flex items-center justify-between gap-3 overflow-hidden rounded-2xl border border-emerald-200 bg-gradient-to-r from-emerald-500/10 to-emerald-500/5 p-4 shadow-sm transition hover:border-emerald-400 dark:border-emerald-900/60 dark:from-emerald-900/30 dark:to-emerald-900/10"
    >
      <span className="flex min-w-0 items-center gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-300">
          <BadgeCheck className="h-5 w-5" />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold text-secondary dark:text-foreground">Become a ZamoraxPay Ambassador</span>
          <span className="mt-0.5 block text-xs text-muted-foreground">
            {data?.status === "rejected"
              ? "You can apply again any time"
              : "Earn commission on every purchase your referrals make"}
          </span>
        </span>
      </span>
      <ArrowRight className="h-4 w-4 shrink-0 text-emerald-600 transition-transform group-hover:translate-x-0.5 dark:text-emerald-300" />
    </Link>
  )
}
