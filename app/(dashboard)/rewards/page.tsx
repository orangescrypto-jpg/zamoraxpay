// app/(dashboard)/rewards/page.tsx
"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { Gift, Users, Flame, ArrowRight } from "lucide-react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { getJSON, setJSON } from "@/lib/storage"
import { useAuth } from "@/hooks/useAuth"
import RewardsWalletCard from "@/components/dashboard/RewardsWalletCard"

interface UnclaimedSummary {
  cashbackUnclaimedKobo: number
  referralUnclaimedKobo: number
  streakUnclaimedKobo: number
}

type ClaimSource = "cashback" | "referral" | "streak"

// Rewards summary only changes when the user makes a purchase or claims.
// Long TTL is fine.
const CACHE_KEY = "zamoraxpay:rewards-summary:v1"
const CACHE_TTL_MS = 5 * 60_000

export default function RewardsPage() {
  const router = useRouter()
  const { isAuthenticated, loading: authLoading } = useAuth()
  const [summary, setSummary] = useState<UnclaimedSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [claiming, setClaiming] = useState<ClaimSource | null>(null)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  // Not logged in - send straight to login, no flash of a fake
  // ₦0.00 rewards page first. redirect param brings them right back
  // here once they sign in, instead of dropping them on /dashboard.
  useEffect(() => {
    if (!authLoading && !isAuthenticated) {
      router.replace("/login?redirect=/rewards")
    }
  }, [authLoading, isAuthenticated, router])

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  async function load() {
    // Cache-first: render cached summary instantly.
    const cached = getJSON<UnclaimedSummary | null>(CACHE_KEY, null)
    if (cached) setSummary(cached)

    setLoading(true)
    setLoadError(null)
    try {
      const headers = await getAuthHeader()
      const res = await fetch("/api/rewards/claim", { headers })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error ?? json.message ?? "Could not load rewards.")
      setSummary(json)
      try { setJSON(CACHE_KEY, json, CACHE_TTL_MS) } catch { /* storage may be unavailable */ }
    } catch (err) {
      // If we have a cached value, suppress the error.
      if (!cached) {
        setLoadError(err instanceof Error ? err.message : "Could not load rewards.")
      }
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!authLoading && isAuthenticated) load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, isAuthenticated])

  async function handleClaim(source: ClaimSource) {
    if (claiming) return
    setClaiming(source)
    setResult(null)
    try {
      const headers = await getAuthHeader()
      const res = await fetch("/api/rewards/claim", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ source }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error ?? json.message ?? "Could not claim this reward.")
      setResult({ success: Boolean(json.success), message: json.message ?? (json.success ? "Reward claimed successfully." : "This reward could not be claimed.") })
      if (json.success) await load()
    } catch (err) {
      setResult({ success: false, message: err instanceof Error ? err.message : "Could not claim this reward." })
    } finally {
      setClaiming(null)
    }
  }

  const cards = [
    {
      source: "cashback" as ClaimSource,
      label: "Cashback",
      amountKobo: summary?.cashbackUnclaimedKobo ?? 0,
      icon: Gift,
      colorClass: "from-emerald-600 to-emerald-800",
      link: "/cashback",
    },
    {
      source: "referral" as ClaimSource,
      label: "Referral bonus",
      amountKobo: summary?.referralUnclaimedKobo ?? 0,
      icon: Users,
      colorClass: "from-blue-600 to-blue-800",
      link: "/referrals",
    },
    {
      source: "streak" as ClaimSource,
      label: "Daily check-in",
      amountKobo: summary?.streakUnclaimedKobo ?? 0,
      icon: Flame,
      colorClass: "from-orange-500 to-amber-600",
      link: "/daily-streak",
    },
  ]

  const totalUnclaimedKobo =
    (summary?.cashbackUnclaimedKobo ?? 0) + (summary?.referralUnclaimedKobo ?? 0) + (summary?.streakUnclaimedKobo ?? 0)

  if (authLoading || !isAuthenticated) return null

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <h1 className="text-2xl font-bold text-primary">Rewards</h1>
      <p className="mt-1 text-sm text-secondary">
        Claim your cashback, referral bonus, and daily check-in rewards to your wallet. Once claimed, the amount
        is transferable and shows up in your transaction history.
      </p>

      {loadError && <div role="alert" className="mt-4 rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{loadError} <button type="button" onClick={load} className="ml-2 font-semibold underline">Try again</button></div>}

      <div className="mt-6 rounded-xl border border-border bg-card p-4">
        <p className="text-xs font-medium text-secondary">Total unclaimed</p>
        <p className="mt-1 text-2xl font-bold text-primary">
          {loading && !summary ? "..." : formatNaira(totalUnclaimedKobo)}
        </p>
      </div>

      <Link
        href="/spin"
        className="mt-4 flex items-center justify-between rounded-xl border border-border bg-card p-4 text-sm font-semibold text-primary hover:bg-muted"
      >
        <span>🎡 Spin &amp; Win, your spins, prizes and history</span>
        <span className="text-xs text-secondary">View →</span>
      </Link>

      {result && (
        <p className={`mt-4 rounded-md p-3 text-sm ${result.success ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>
          {result.message}
        </p>
      )}

      {/* Claimed rewards form their own withdrawable pool: cashback +
          referral bonus + daily check-in rewards, cashable out to a bank
          account through the standard admin-reviewed withdrawal flow. */}
      <div className="mt-6">
        <RewardsWalletCard />
      </div>

      <div className="mt-6 space-y-4">
        {cards.map((card) => {
          const Icon = card.icon
          return (
            <div
              key={card.source}
              className={`overflow-hidden rounded-2xl bg-gradient-to-br ${card.colorClass} p-5 text-white shadow-lg`}
            >
              <div className="flex items-center justify-between">
                <div>
                  <div className="flex items-center gap-2 text-sm font-medium text-white/80">
                    <Icon className="h-4 w-4" />
                    {card.label}
                  </div>
                  <p className="mt-1 text-2xl font-bold tracking-tight">
                    {loading && !summary ? "..." : formatNaira(card.amountKobo)}
                  </p>
                </div>
                <button
                  onClick={() => handleClaim(card.source)}
                  disabled={loading || claiming === card.source || !card.amountKobo}
                  className="rounded-full bg-card px-4 py-2 text-sm font-semibold text-primary hover:bg-card/90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {claiming === card.source ? "Claiming..." : "Claim"}
                </button>
              </div>
              <Link
                href={card.link}
                className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-white/80 hover:text-white"
              >
                View details <ArrowRight className="h-3 w-3" />
              </Link>
            </div>
          )
        })}
      </div>

      <p className="mt-6 text-xs text-secondary/70">
        Claimed cashback, referral bonus, and daily check-in rewards are usable for purchases and transfers right away,
        and can also be withdrawn to your bank account from the Rewards balance card above. Only claimed rewards count
        toward the withdrawable balance, unclaimed rewards stay on their own cards until you claim them.
      </p>
    </div>
  )
}
