// app/(dashboard)/dashboard/page.tsx
"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import {
  Smartphone,
  Wifi,
  Tv,
  Zap,
  GraduationCap,
  Dices,
  Ticket,
  CardSim,
  MessageSquareText,
  Wallet,
  ArrowDownToLine,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Clock,
  ArrowRight,
  Gift,
  Users,
  Banknote,
  Globe,
  PartyPopper,
  Search,
  Star,
  ArrowUp,
  ArrowDown,
  PiggyBank,
  HeartHandshake,
  type LucideIcon,
  Eye,
  EyeOff,
  ClipboardList,
} from "lucide-react"
// Eye icons for balance privacy
import { useAuth } from "@/hooks/useAuth"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { getJSON, setJSON } from "@/lib/storage"
import { beneficiaryBuyHref } from "@/lib/beneficiaryBuy"
import { getQuickBuyRecipients, type QuickBuyRecipient } from "@/lib/quickBuyStore"
import { DashboardAnnouncement } from "@/components/dashboard/DashboardAnnouncement"
import {
  DashboardPopupAnnouncement,
  type AnnouncementPopupState,
} from "@/components/dashboard/DashboardPopupAnnouncement"
import { SpinCard } from "@/components/dashboard/SpinCard"
import { SpinPopup } from "@/components/dashboard/SpinPopup"
import { useSpinStatus } from "@/components/dashboard/useSpinStatus"
import { ReceiptButton } from "@/components/dashboard/ReceiptButton"
import { ReferralPromoCard } from "@/components/dashboard/ReferralPromoCard"
import { AmbassadorPromoCard } from "@/components/dashboard/AmbassadorPromoCard"
import { Skeleton } from "@/components/ui/skeleton"
import { PullToRefresh } from "@/components/shared/PullToRefresh"
import { GuidedTour, type TourDef } from "@/components/shared/GuidedTour"
import PurchaseRetryBanner from "@/components/shared/PurchaseRetryBanner"

// First-time-user guided tour. Auto-shows on first dashboard visit,
// never again after the user dismisses it. They can replay it from the
// Page tools panel (LocalExperienceTools).
const DASHBOARD_TOUR: TourDef = {
  id: "dashboard-v1",
  steps: [
    {
      selector: "a[href='/wallet']",
      title: "Your wallet balance",
      body: "This is your current balance. Tap the eye icon to hide it from people looking over your shoulder.",
      position: "bottom",
    },
    {
      selector: "a[href='/wallet']",
      title: "Top up here",
      body: "Tap Fund wallet to add money with your debit card or bank transfer. You'll only pay for what you use.",
      position: "bottom",
    },
    {
      selector: "h2:has(+ div [class*='grid'])",
      title: "Quick actions",
      body: "Pin the services you use most. Star them to keep them on top. Reorder them with the arrows.",
      position: "bottom",
    },
    {
      selector: "a[href='/daily-streak']",
      title: "Check in daily",
      body: "Earn free wallet credit by checking in every day. The longer your streak, the bigger the reward.",
      position: "bottom",
    },
    {
      selector: "a[href='/history']",
      title: "Recent transactions",
      body: "All your purchases and wallet activity land here. Tap any transaction to see its receipt and PINs.",
      position: "top",
    },
  ],
}

// Cache-first storage key for dashboard summary. Short TTL - we want the
// user to see their *current* balance most of the time, but render the
// cached value instantly on mount and refresh in the background.
const SUMMARY_CACHE_KEY = "zamoraxpay:dashboard-summary:v1"
const SUMMARY_TTL_MS = 30_000  // 30 seconds

interface Order {
  id: string
  service_type: string
  network_or_biller: string
  amount_kobo: number
  display_amount_kobo?: number
  is_free_prize?: boolean
  status: string
  created_at: string
}

interface WalletTx {
  id: string
  type: string
  direction: "credit" | "debit"
  amount_kobo: number
  created_at: string
}

// RETENTION FEATURE — quick-buy: a recent successful airtime/data
// recipient, rendered as a one-tap card that deep-links the buy page
// with the number pre-filled. Built entirely from this device's local
// purchase log (lib/quickBuyStore.ts), per device, no server round
// trip. Removing lib/quickBuyStore.ts, the section below, and
// lib/beneficiaryBuy.ts removes the feature entirely.

type ActivityItem =
  | { kind: "order"; id: string; created_at: string; data: Order }
  | { kind: "wallet"; id: string; created_at: string; data: WalletTx }


// Quick-action tiles, Opay/PalmPay-style: every entry is a soft
// rounded-square card with a duotone gradient icon tile, color-coded by
// category. "money" services (wallet moves: withdraw, A2C, rewards,
// play-to-earn) get rich gradient tiles and sit first; "spend"
// services (airtime, data, bills) get lighter pastel duotones; "other"
// is tooling. Icons all stay lucide-react at one consistent weight.
const QUICK_LINKS: {
  href: string
  label: string
  icon: LucideIcon
  category: "money" | "spend" | "other"
  tileClass: string
}[] = [
  { href: "/refund", label: "Withdraw", icon: ArrowDownToLine, category: "money", tileClass: "from-emerald-500 to-green-700 text-white" },
  { href: "/dashboard/services/airtime-to-cash", label: "A2C Wallet", icon: Banknote, category: "money", tileClass: "from-lime-500 to-emerald-700 text-white" },
  { href: "/rewards", label: "Rewards", icon: Gift, category: "money", tileClass: "from-violet-500 to-purple-700 text-white" },
  // RETENTION FEATURE — savings vault quick action. Remove this entry,
  // /savings and src/services/savingsVault.ts to remove the feature.
  { href: "/savings", label: "Vault", icon: PiggyBank, category: "money", tileClass: "from-teal-500 to-emerald-700 text-white" },
  // GIFT SERVICES - the hub at /gifts (create, redeem, my gifts).
  { href: "/gifts", label: "Gift Services", icon: HeartHandshake, category: "money", tileClass: "from-rose-500 to-pink-700 text-white" },
  // WALLET-TO-WALLET TRANSFERS - send money by phone number.
  { href: "/dashboard/transfer", label: "Send Money", icon: Banknote, category: "money", tileClass: "from-sky-500 to-indigo-700 text-white" },
  { href: "/play", label: "Play & Earn", icon: PartyPopper, category: "money", tileClass: "from-fuchsia-500 to-pink-700 text-white" },
  { href: "/dashboard/services/airtime", label: "Airtime", icon: Smartphone, category: "spend", tileClass: "from-blue-100 to-blue-200 text-blue-700 dark:from-blue-950/60 dark:to-blue-900/60 dark:text-blue-300" },
  { href: "/dashboard/services/data", label: "Data", icon: Wifi, category: "spend", tileClass: "from-violet-100 to-violet-200 text-violet-700 dark:from-violet-950/60 dark:to-violet-900/60 dark:text-violet-300" },
  { href: "/dashboard/services/cable", label: "Cable TV", icon: Tv, category: "spend", tileClass: "from-orange-100 to-orange-200 text-orange-700 dark:from-orange-950/60 dark:to-orange-900/60 dark:text-orange-300" },
  { href: "/dashboard/services/electricity", label: "Electricity", icon: Zap, category: "spend", tileClass: "from-amber-100 to-amber-200 text-amber-700 dark:from-amber-950/60 dark:to-amber-900/60 dark:text-amber-300" },
  { href: "/dashboard/services/exam-pin", label: "Exam PIN", icon: GraduationCap, category: "spend", tileClass: "from-emerald-100 to-emerald-200 text-emerald-700 dark:from-emerald-950/60 dark:to-emerald-900/60 dark:text-emerald-300" },
  { href: "/dashboard/services/epin", label: "ePIN", icon: Ticket, category: "spend", tileClass: "from-fuchsia-100 to-fuchsia-200 text-fuchsia-700 dark:from-fuchsia-950/60 dark:to-fuchsia-900/60 dark:text-fuchsia-300" },
  { href: "/dashboard/services/betting", label: "Betting", icon: Dices, category: "spend", tileClass: "from-rose-100 to-rose-200 text-rose-700 dark:from-rose-950/60 dark:to-rose-900/60 dark:text-rose-300" },
  { href: "/dashboard/services/esim", label: "eSIM Bundles", icon: CardSim, category: "spend", tileClass: "from-teal-100 to-teal-200 text-teal-700 dark:from-teal-950/60 dark:to-teal-900/60 dark:text-teal-300" },
  { href: "/dashboard/services/bulk-sms", label: "Bulk SMS", icon: MessageSquareText, category: "spend", tileClass: "from-sky-100 to-sky-200 text-sky-700 dark:from-sky-950/60 dark:to-sky-900/60 dark:text-sky-300" },
  { href: "/dashboard/services/international-topup", label: "International Top-up", icon: Globe, category: "spend", tileClass: "from-cyan-100 to-cyan-200 text-cyan-700 dark:from-cyan-950/60 dark:to-cyan-900/60 dark:text-cyan-300" },
  { href: "/dashboard/services/bulk-data", label: "Bulk Data", icon: Users, category: "spend", tileClass: "from-indigo-100 to-indigo-200 text-indigo-700 dark:from-indigo-950/60 dark:to-indigo-900/60 dark:text-indigo-300" },
  { href: "/dashboard/services/bulk-airtime", label: "Bulk Airtime", icon: Users, category: "spend", tileClass: "from-blue-100 to-sky-200 text-sky-700 dark:from-sky-950/60 dark:to-sky-900/60 dark:text-sky-300" },
  { href: "/dashboard/services/bulk-groups", label: "Contact Groups", icon: ClipboardList, category: "other", tileClass: "from-slate-100 to-slate-200 text-slate-700 dark:from-slate-900/60 dark:to-slate-800/60 dark:text-slate-300" },
]

const STATUS_STYLES: Record<string, { badge: string; icon: LucideIcon; iconClass: string }> = {
  success: { badge: "text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40", icon: CheckCircle2, iconClass: "text-emerald-600 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40" },
  failed: { badge: "text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40", icon: XCircle, iconClass: "text-red-600 dark:text-red-300 bg-red-50 dark:bg-red-950/40" },
}

function statusStyle(status: string) {
  return (
    STATUS_STYLES[status] ?? {
      badge: "text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40",
      icon: Clock,
      iconClass: "text-amber-600 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40",
    }
  )
}

const WALLET_LABELS: Record<string, string> = {
  funding: "Wallet funding",
  refund: "Refund",
  cashback: "Cashback",
  referral_bonus: "Referral bonus",
  daily_streak: "Daily check-in reward",
  spin_reward: "Spin & Win prize",
  reseller_upgrade: "Reseller upgrade",
  admin_adjustment: "Wallet adjustment",
  ambassador_commission: "Ambassador commission",
  ambassador_tier_bonus: "Ambassador tier bonus",
  ambassador_payout: "Ambassador payout",
  a2c_credit: "Airtime-to-Cash",
  rewards_withdrawal: "Rewards withdrawal",
  // RETENTION FEATURE — savings vault ledger labels.
  savings_lock: "Vault deposit",
  savings_unlock: "Vault withdrawal",
  // WALLET-TO-WALLET TRANSFERS ledger labels.
  wallet_transfer_out: "Transfer sent",
  wallet_transfer_in: "Transfer received",
  // GIFT SERVICES ledger labels.
  gift_create: "Gift created",
  gift_refund: "Gift refund",
  gift_redeem: "Gift received",
}

export default function DashboardPage() {
  const { user } = useAuth()
  const [balanceKobo, setBalanceKobo] = useState<number | null>(null)
  const [a2cBalanceKobo, setA2cBalanceKobo] = useState<number | null>(null)
  const [rewardsBalanceKobo, setRewardsBalanceKobo] = useState<number | null>(null)
  const [balanceVisible, setBalanceVisible] = useState(() => {
    if (typeof window === "undefined") return true
    try { return localStorage.getItem("zamoraxpay:show-balance") !== "0" } catch { return true }
  })
  const [balanceUpdatedAt, setBalanceUpdatedAt] = useState<number | null>(null)
  const [activity, setActivity] = useState<ActivityItem[]>([])
  const [quickBuy, setQuickBuy] = useState<QuickBuyRecipient[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [quickActionQuery, setQuickActionQuery] = useState("")
  const [pinnedQuickLinks, setPinnedQuickLinks] = useState<string[]>([])
  const [quickLinkOrder, setQuickLinkOrder] = useState<string[]>([])
  const [manageQuickActions, setManageQuickActions] = useState(false)
  const [canCheckInToday, setCanCheckInToday] = useState(false)
  const [nextRewardKobo, setNextRewardKobo] = useState(0)
  const [streakLoaded, setStreakLoaded] = useState(false)
  const spin = useSpinStatus()
  const [announcementPopupState, setAnnouncementPopupState] = useState<AnnouncementPopupState>("checking")

  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem("zamoraxpay:pinned-quick-actions") || "[]")
      if (Array.isArray(saved)) setPinnedQuickLinks(saved.filter((value): value is string => typeof value === "string" && QUICK_LINKS.some((link) => link.href === value)).slice(0, QUICK_LINKS.length))
      const savedOrder = JSON.parse(window.localStorage.getItem("zamoraxpay:quick-action-order") || "[]")
      if (Array.isArray(savedOrder)) setQuickLinkOrder(savedOrder.filter((value): value is string => typeof value === "string" && QUICK_LINKS.some((link) => link.href === value)))
    } catch {
      setPinnedQuickLinks([])
      setQuickLinkOrder([])
    }
  }, [])

  function toggleQuickLink(href: string) {
    setPinnedQuickLinks((previous) => {
      const next = previous.includes(href) ? previous.filter((value) => value !== href) : [href, ...previous]
      try { window.localStorage.setItem("zamoraxpay:pinned-quick-actions", JSON.stringify(next)) } catch {}
      return next
    })
  }

  function moveQuickLink(href: string, direction: -1 | 1) {
    const current = QUICK_LINKS.map((link) => link.href)
    const ordered = [...current].sort((a, b) => {
      const ai = quickLinkOrder.indexOf(a)
      const bi = quickLinkOrder.indexOf(b)
      return (ai < 0 ? current.indexOf(a) + current.length : ai) - (bi < 0 ? current.indexOf(b) + current.length : bi)
    })
    const index = ordered.indexOf(href)
    const target = index + direction
    if (index < 0 || target < 0 || target >= ordered.length) return
    ;[ordered[index], ordered[target]] = [ordered[target], ordered[index]]
    setQuickLinkOrder(ordered)
    try { window.localStorage.setItem("zamoraxpay:quick-action-order", JSON.stringify(ordered)) } catch { /* local preferences are optional */ }
  }

  const visibleQuickLinks = QUICK_LINKS
    .filter((link) => `${link.label} ${link.href}`.toLowerCase().includes(quickActionQuery.trim().toLowerCase()))
    .sort((a, b) => {
      const pinDifference = Number(pinnedQuickLinks.includes(b.href)) - Number(pinnedQuickLinks.includes(a.href))
      if (pinDifference) return pinDifference
      const base = QUICK_LINKS.map((link) => link.href)
      const aIndex = quickLinkOrder.indexOf(a.href)
      const bIndex = quickLinkOrder.indexOf(b.href)
      return (aIndex < 0 ? base.indexOf(a.href) + base.length : aIndex) - (bIndex < 0 ? base.indexOf(b.href) + base.length : bIndex)
    })

  const recentServices = activity
    .filter((item): item is Extract<ActivityItem, { kind: "order" }> => item.kind === "order")
    .map((item) => {
      const service = item.data.service_type.toLowerCase().replace(/\s+/g, "_")
      const path = ({ airtime: "/dashboard/services/airtime", data: "/dashboard/services/data", cable: "/dashboard/services/cable", electricity: "/dashboard/services/electricity", exam_pin: "/dashboard/services/exam-pin", epin: "/dashboard/services/epin", betting: "/dashboard/services/betting", bulk_data: "/dashboard/services/bulk-data", bulk_airtime: "/dashboard/services/bulk-airtime" } as Record<string, string>)[service]
      return path ? QUICK_LINKS.find((link) => link.href === path) : undefined
    })
    .filter((link): link is (typeof QUICK_LINKS)[number] => Boolean(link))
    .filter((link, index, list) => list.findIndex((candidate) => candidate.href === link.href) === index)
    .slice(0, 3)

  // Quick buy is derived entirely from this device's local purchase log
  // (lib/quickBuyStore.ts), independent of the summary cache/network
  // cycle below, so it is per-device and needs no server round trip.
  useEffect(() => {
    setQuickBuy(getQuickBuyRecipients())
  }, [])

  useEffect(() => {
    let cancelled = false

    async function load() {
      // Cache-first: render the cached summary instantly (if present)
      // before kicking off the network request. This makes back-button
      // and re-mounts feel instant on 2G/3G networks - the user sees
      // their balance, recent transactions, and quick actions without
      // waiting for a fresh fetch.
      const cached = getJSON<{ balanceKobo?: number; a2cBalanceKobo?: number; rewardsBalanceKobo?: number; orders?: Order[]; walletTransactions?: WalletTx[]; streak?: { canCheckInToday?: boolean; nextRewardKobo?: number }; activity?: ActivityItem[] } | null>(SUMMARY_CACHE_KEY, null as unknown as { balanceKobo?: number; a2cBalanceKobo?: number; rewardsBalanceKobo?: number; orders?: Order[]; walletTransactions?: WalletTx[]; streak?: { canCheckInToday?: boolean; nextRewardKobo?: number }; activity?: ActivityItem[] } | null)
      if (cached && !cancelled) {
        if (typeof cached.balanceKobo === "number") {
          setBalanceKobo(cached.balanceKobo)
          setBalanceUpdatedAt(Date.now())
        }
        if (typeof cached.a2cBalanceKobo === "number") setA2cBalanceKobo(cached.a2cBalanceKobo)
        if (typeof cached.rewardsBalanceKobo === "number") setRewardsBalanceKobo(cached.rewardsBalanceKobo)
        if (cached.streak) {
          setCanCheckInToday(Boolean(cached.streak.canCheckInToday))
          setNextRewardKobo(cached.streak.nextRewardKobo ?? 0)
          setStreakLoaded(true)
        }
        if (Array.isArray(cached.activity)) {
          setActivity(cached.activity.slice(0, 5))
        }
        // We have a cached render - mark loading false even before the
        // network call returns. The fresh fetch will silently update
        // state when it lands.
        setLoading(false)
      }

      try {
        const supabase = createClient()
        const { data: { session } } = await supabase.auth.getSession()
        if (!session?.access_token) throw new Error("Your session could not be verified. Please sign in again.")
        const headers = { Authorization: `Bearer ${session.access_token}` }

        const res = await fetch("/api/dashboard/summary", { headers })
        if (!res.ok) throw new Error("We could not load your wallet summary. Please try again.")
        const data = await res.json()
        if (cancelled) return

        setBalanceKobo(data.balanceKobo ?? 0)
        setBalanceUpdatedAt(Date.now())
        setA2cBalanceKobo(typeof data.a2cBalanceKobo === "number" ? data.a2cBalanceKobo : 0)
        setRewardsBalanceKobo(typeof data.rewardsBalanceKobo === "number" ? data.rewardsBalanceKobo : 0)
        setCanCheckInToday(Boolean(data.streak?.canCheckInToday))
        setNextRewardKobo(data.streak?.nextRewardKobo ?? 0)
        setStreakLoaded(true)

        const orders: Order[] = data.orders ?? []
        const walletTransactions: WalletTx[] = data.walletTransactions ?? []

        // Purchases already appear as an order row, so skip the paired
        // "purchase" wallet_transactions row here to avoid double-listing
        // the same event - everything else (funding, refunds, cashback,
        // bonuses, admin adjustments) is wallet-only and shown as-is.
        const merged: ActivityItem[] = [
          ...orders.map((o): ActivityItem => ({ kind: "order", id: o.id, created_at: o.created_at, data: o })),
          ...walletTransactions
            .filter((w) => w.type !== "purchase")
            .map((w): ActivityItem => ({ kind: "wallet", id: w.id, created_at: w.created_at, data: w })),
        ].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())

        const recentActivity = merged.slice(0, 5)
        setActivity(recentActivity)

        // Persist to localStorage for the next mount.
        try {
          setJSON(SUMMARY_CACHE_KEY, {
            balanceKobo: data.balanceKobo ?? 0,
            a2cBalanceKobo: data.a2cBalanceKobo ?? 0,
            rewardsBalanceKobo: data.rewardsBalanceKobo ?? 0,
            streak: data.streak,
            activity: recentActivity,
            cachedAt: Date.now(),
          }, SUMMARY_TTL_MS)
        } catch { /* storage may be unavailable - non-fatal */ }
      } catch (error) {
        if (!cancelled) {
          // Only show the error if we have no cached fallback to render.
          if (!cached) {
            setLoadError(error instanceof Error ? error.message : "We could not load your dashboard. Please try again.")
            setLoading(false)
          }
          // Else: cache is rendering; the error will surface on next manual retry.
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    load()
    return () => {
      cancelled = true
    }
  }, [retryCount])

  const firstName = user?.fullName?.split(" ")[0]
  const hour = new Date().getHours()
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening"

  return (
    <PullToRefresh onRefresh={async () => { setRetryCount((c) => c + 1) }}>
    <div className="mx-auto max-w-3xl px-4 py-8 sm:py-10">
      <GuidedTour tour={DASHBOARD_TOUR} />

      {/* RETENTION FEATURE (localStorage): purchases that failed on a bad
          connection, saved locally for a one-tap retry. */}
      <PurchaseRetryBanner className="mt-4" />

      <div className="flex items-baseline justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-secondary">{greeting}{firstName ? `, ${firstName}` : ""}</p>
          <h1 className="mt-0.5 text-[1.65rem] font-semibold tracking-tight text-primary">
            Your wallet
          </h1>
        </div>
      </div>

      {/* Balance card - the one bold move on this page */}
      <div className="relative mt-5 overflow-hidden rounded-[20px] bg-balance-card p-6 text-white shadow-[0_20px_40px_-16px_rgba(15,30,77,0.55)] sm:p-7">
        <svg
          aria-hidden
          className="pointer-events-none absolute -right-10 -top-14 h-56 w-56 opacity-[0.16]"
          viewBox="0 0 200 200"
        >
          <circle cx="100" cy="100" r="99" fill="none" stroke="white" strokeWidth="1" />
          <circle cx="100" cy="100" r="74" fill="none" stroke="white" strokeWidth="1" />
          <circle cx="100" cy="100" r="49" fill="none" stroke="white" strokeWidth="1" />
        </svg>

        <div className="relative flex items-center gap-2 text-[13px] font-medium text-white/60">
          <Wallet className="h-3.5 w-3.5" />
          Wallet balance
        </div>
        <div className="relative mt-2 flex items-center gap-2">
          <p className="font-[600] text-[2.5rem] leading-none tracking-tight tabular-nums sm:text-[2.75rem]">
            {loading ? (
              <span className="inline-block h-9 w-40 animate-pulse rounded-md bg-white/10 align-middle" aria-label="Loading wallet balance" />
            ) : loadError ? (
              <span className="text-lg font-medium">Balance unavailable</span>
            ) : balanceVisible ? (
              formatNaira(balanceKobo ?? 0)
            ) : (
              "₦••••••"
            )}
          </p>
          {!loading && !loadError && (
            <button
              type="button"
              onClick={() => {
                setBalanceVisible((v) => {
                  const next = !v
                  try { localStorage.setItem("zamoraxpay:show-balance", next ? "1" : "0") } catch {}
                  return next
                })
              }}
              className="rounded-lg p-1.5 text-white/70 hover:bg-white/10 hover:text-white"
              aria-label={balanceVisible ? "Hide balance" : "Show balance"}
            >
              {balanceVisible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          )}
        </div>
        {balanceUpdatedAt && !loading && (
          <p className="relative mt-1 text-[11px] text-white/50">
            Updated {Math.max(0, Math.round((Date.now() - balanceUpdatedAt) / 1000))}s ago
          </p>
        )}

        <div className="relative mt-6 flex items-center gap-2.5">
          <Link
            href="/wallet"
            className="inline-flex items-center gap-1.5 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-[#0F1E4D] transition hover:bg-blue-50 dark:bg-white/10 dark:text-white dark:hover:bg-white/20 dark:bg-blue-950/40"
          >
            <Wallet className="h-4 w-4" />
            Fund wallet
          </Link>
          <Link
            href="/rewards"
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/20 bg-white/[0.06] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-white/[0.12]"
          >
            <Gift className="h-4 w-4" />
            Rewards
          </Link>
        </div>
      </div>

      {/* Side pools: converted airtime and claimed rewards each hold
          their own withdrawable balance, surfaced right under the main
          wallet in the same visual language. Hidden entirely when the
          summary reports nothing in them, so the dashboard stays calm. */}
      {(a2cBalanceKobo !== null && a2cBalanceKobo > 0) || (rewardsBalanceKobo !== null && rewardsBalanceKobo > 0) ? (
        <div className="mt-4 grid grid-cols-2 gap-3">
          <Link
            href="/dashboard/services/airtime-to-cash"
            className="group flex flex-col justify-between overflow-hidden rounded-2xl bg-gradient-to-br from-[#14532D] to-[#052E16] p-4 text-white shadow-[0_14px_30px_-18px_rgba(5,46,22,0.7)] transition hover:-translate-y-0.5 hover:shadow-[0_18px_34px_-18px_rgba(5,46,22,0.8)]"
          >
            <span className="flex items-center gap-1.5 text-[12px] font-medium text-white/70">
              <Banknote className="h-3.5 w-3.5" />
              A2C wallet
            </span>
            <span className="mt-3 block text-xl font-semibold tracking-tight tabular-nums">
              {a2cBalanceKobo === null ? <span className="inline-block h-6 w-24 animate-pulse rounded-md bg-white/15" /> : balanceVisible ? formatNaira(a2cBalanceKobo) : "₦••••••"}
            </span>
            <span className="mt-2 text-[11px] text-white/55">From converted airtime. Withdraw or move to wallet.</span>
          </Link>
          <Link
            href="/rewards"
            className="group flex flex-col justify-between overflow-hidden rounded-2xl bg-gradient-to-br from-indigo-700 to-violet-900 p-4 text-white shadow-[0_14px_30px_-18px_rgba(76,29,149,0.7)] transition hover:-translate-y-0.5 hover:shadow-[0_18px_34px_-18px_rgba(76,29,149,0.8)]"
          >
            <span className="flex items-center gap-1.5 text-[12px] font-medium text-white/70">
              <Gift className="h-3.5 w-3.5" />
              Rewards wallet
            </span>
            <span className="mt-3 block text-xl font-semibold tracking-tight tabular-nums">
              {rewardsBalanceKobo === null ? <span className="inline-block h-6 w-24 animate-pulse rounded-md bg-white/15" /> : balanceVisible ? formatNaira(rewardsBalanceKobo) : "₦••••••"}
            </span>
            <span className="mt-2 text-[11px] text-white/55">Claimed cashback, referral and check-in rewards.</span>
          </Link>
        </div>
      ) : null}

      {streakLoaded && canCheckInToday && (
        <Link
          href="/daily-streak"
          className="mt-4 flex items-center gap-3 rounded-2xl border border-teal-200/70 dark:border-teal-900/60 bg-teal-50 dark:bg-teal-950/40 px-4 py-3.5 text-sm text-teal-900 dark:text-teal-100 transition hover:bg-teal-100 dark:hover:bg-teal-900/40"
        >
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-teal-100 text-teal-700 dark:text-teal-300">
            <Gift className="h-4.5 w-4.5" />
          </span>
          <span className="flex-1">
            Check in today to earn{" "}
            <span className="font-semibold">{formatNaira(nextRewardKobo)}</span> and keep your streak going.
          </span>
          <ArrowRight className="h-4 w-4 shrink-0 text-teal-600 dark:text-teal-300" />
        </Link>
      )}

      {user && !user.hasTransactionPin && (
        <div className="mt-4 flex items-start gap-3 rounded-2xl border border-amber-200/70 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 px-4 py-3.5 text-sm text-amber-900 dark:text-amber-100">
          <AlertTriangle className="mt-0.5 h-4.5 w-4.5 shrink-0 text-amber-500" />
          <p>
            You haven't set a transaction PIN yet.{" "}
            <Link href="/settings" className="font-semibold underline underline-offset-2">
              Set it up in Settings
            </Link>{" "}
            to start making purchases.
          </p>
        </div>
      )}

      <DashboardAnnouncement />
      {/* Spin card: always directly below the announcement banner, above Quick actions. */}
      <SpinCard spin={spin} />
      <DashboardPopupAnnouncement onStateChange={setAnnouncementPopupState} />
      {/* Spin popup waits until the announcement popup is closed so they never stack. */}
      <SpinPopup spin={spin} blocked={announcementPopupState !== "closed"} />

      <div className="mt-9">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[15px] font-semibold text-primary">Quick actions</h2>
            <p className="mt-1 text-xs text-muted-foreground">Pin the services you use most. Your choices stay on this device.</p>
          </div>
          <div className="flex items-center gap-2">
            {pinnedQuickLinks.length > 0 && <span className="rounded-full bg-amber-50 dark:bg-amber-950/40 px-2.5 py-1 text-xs font-medium text-amber-800 dark:text-amber-200">{pinnedQuickLinks.length} pinned</span>}
            <button type="button" onClick={() => setManageQuickActions((value) => !value)} aria-pressed={manageQuickActions} className="rounded-lg border border-border bg-white px-3 py-2 text-xs font-semibold text-secondary hover:border-primary hover:text-primary dark:bg-secondary dark:text-secondary-foreground dark:hover:text-primary">{manageQuickActions ? "Done" : "Reorder"}</button>
          </div>
        </div>
        <label className="relative mt-3 block">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input value={quickActionQuery} onChange={(event) => setQuickActionQuery(event.target.value)} placeholder="Find a service or action" aria-label="Search quick actions" className="h-11 w-full rounded-xl border border-border bg-white pl-9 pr-3 text-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/10" />
        </label>
        {visibleQuickLinks.length > 0 ? <div className="mt-3.5 grid grid-cols-4 gap-2.5 sm:grid-cols-5 sm:gap-3">
          {visibleQuickLinks.map((link) => {
            const Icon = link.icon
            const showBadge = link.href === "/play" && (spin.status?.tickets.length ?? 0) > 0
            const isPinned = pinnedQuickLinks.includes(link.href)
            const isMoney = link.category === "money"
            return (
              <div key={link.href} className="relative min-w-0">
                <Link href={link.href} className={`group flex min-h-[104px] h-full flex-col items-center justify-center gap-2 rounded-2xl border px-2 py-3.5 text-center shadow-[0_2px_10px_-6px_rgba(15,30,77,0.25)] transition duration-200 hover:-translate-y-0.5 hover:shadow-[0_10px_22px_-12px_rgba(15,30,77,0.35)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${isMoney ? "border-emerald-200/70 bg-gradient-to-b from-white to-emerald-50/60 dark:border-emerald-900/60 dark:from-white/[0.04] dark:to-emerald-950/30" : "border-border/70 bg-card"}`}>
                  {showBadge && <span className="absolute right-2.5 top-2.5 flex h-2.5 w-2.5 rounded-full bg-red-500" aria-label="New activity" />}
                  <span className={`flex h-11 w-11 items-center justify-center rounded-xl bg-gradient-to-br shadow-inner transition group-hover:scale-105 ${link.tileClass}`}>
                    <Icon className="h-[22px] w-[22px]" strokeWidth={2} />
                  </span>
                  <span className={`text-xs leading-tight ${isMoney ? "font-semibold text-secondary group-hover:text-primary" : "font-medium text-secondary group-hover:text-primary"}`}>{link.label}</span>
                </Link>
                {manageQuickActions && <div className="absolute bottom-2 right-2 z-10 flex gap-1">
                  <button type="button" onClick={() => moveQuickLink(link.href, -1)} disabled={visibleQuickLinks[0]?.href === link.href} aria-label={`Move ${link.label} earlier`} className="flex h-7 w-7 items-center justify-center rounded-full border border-border bg-white text-secondary shadow-sm disabled:opacity-30"><ArrowUp className="h-3.5 w-3.5" /></button>
                  <button type="button" onClick={() => moveQuickLink(link.href, 1)} disabled={visibleQuickLinks[visibleQuickLinks.length - 1]?.href === link.href} aria-label={`Move ${link.label} later`} className="flex h-7 w-7 items-center justify-center rounded-full border border-border bg-white text-secondary shadow-sm disabled:opacity-30"><ArrowDown className="h-3.5 w-3.5" /></button>
                </div>}
                <button type="button" onClick={() => toggleQuickLink(link.href)} aria-label={`${isPinned ? "Unpin" : "Pin"} ${link.label}`} aria-pressed={isPinned} title={isPinned ? "Unpin shortcut" : "Pin shortcut"} className={`absolute right-1.5 top-1.5 z-10 flex h-7 w-7 items-center justify-center rounded-full border shadow-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${isPinned ? "border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300" : "border-border bg-card/95 text-muted-foreground/70 hover:text-amber-600 dark:text-amber-300/70"}`}><Star className={`h-3.5 w-3.5 ${isPinned ? "fill-current" : ""}`} /></button>
              </div>
            )
          })}
        </div> : <div className="mt-3 rounded-2xl border border-dashed border-border bg-card px-5 py-8 text-center"><p className="text-sm font-medium text-secondary">No matching actions</p><p className="mt-1 text-xs text-muted-foreground">Try another service name.</p><button type="button" onClick={() => setQuickActionQuery("")} className="mt-3 text-xs font-semibold text-primary hover:underline">Clear search</button></div>}
      </div>

      {/* RETENTION FEATURE — quick-buy cards for recent successful
          recipients. Two taps total: tap card → review & pay. The href
          deep-links the airtime/data page with the number pre-filled. */}
      {quickBuy.length > 0 && !loading && (
        <section className="mt-5 rounded-2xl border border-border/70 bg-card p-4 shadow-sm sm:p-5" aria-labelledby="quick-buy-title">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 id="quick-buy-title" className="text-sm font-semibold text-secondary">Quick buy</h2>
              <p className="mt-1 text-xs text-muted-foreground">Repeat a recent purchase with the number pre-filled.</p>
            </div>
            <Link href="/beneficiaries" className="text-xs font-semibold text-primary hover:underline">Saved</Link>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {quickBuy.map((r) => {
              const href = beneficiaryBuyHref({ service_type: r.serviceType, network_or_biller: r.networkOrBiller, recipient: r.recipient })
              if (!href) return null
              return (
                <Link
                  key={`${r.serviceType}-${r.recipient}`}
                  href={href}
                  className="group flex min-w-0 flex-col justify-center gap-1 rounded-xl border border-border bg-card px-3 py-3 transition hover:border-primary/40 hover:bg-primary/5"
                >
                  <span className="truncate text-sm font-semibold text-secondary group-hover:text-primary">{r.recipient}</span>
                  <span className="truncate text-[11px] capitalize text-muted-foreground">
                    {r.serviceType.replaceAll("_", " ")} · {r.networkOrBiller}{r.times > 1 ? ` · ${r.times}×` : ""}
                  </span>
                </Link>
              )
            })}
          </div>
        </section>
      )}

      {recentServices.length > 0 && !loading && (
        <section className="mt-5 rounded-2xl border border-border/70 bg-card p-4 shadow-sm sm:p-5" aria-labelledby="recent-services-title">
          <div className="flex items-center justify-between gap-3">
            <div><h2 id="recent-services-title" className="text-sm font-semibold text-secondary">Recently used</h2><p className="mt-1 text-xs text-muted-foreground">Quickly return to a service from your recent activity.</p></div>
            <Link href="/history" className="text-xs font-semibold text-primary hover:underline">View history</Link>
          </div>
          <div className="mt-3 grid grid-cols-3 gap-2">
            {recentServices.map((link) => { const Icon = link.icon; return <Link key={link.href} href={link.href} className="flex min-w-0 flex-col items-center gap-2 rounded-xl border border-border bg-card px-2 py-3 text-center transition hover:border-primary/40 hover:bg-primary/5"><span className={`flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br ${link.tileClass}`}><Icon className="h-4 w-4" strokeWidth={2} /></span><span className="text-xs font-medium leading-tight text-secondary">{link.label}</span></Link> })}
          </div>
        </section>
      )}

      {/* Referral progress + active promo — both read existing APIs via
          the cached-fetch hook, render nothing until data lands, and
          never block the rest of the dashboard. */}
      <div className="mt-5">
        <ReferralPromoCard />
        <AmbassadorPromoCard />
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Link
          href="/history"
          className="group flex items-center gap-3 rounded-2xl border border-border/70 bg-card p-4 shadow-sm transition hover:-translate-y-0.5 hover:border-blue-200 dark:border-blue-900/60 hover:shadow-md"
        >
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-50 dark:bg-blue-950/40 text-blue-600 dark:text-blue-300">
            <Clock className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold text-secondary">Need a past receipt?</span>
            <span className="mt-0.5 block text-xs text-muted-foreground">Open your full transaction history.</span>
          </span>
          <ArrowRight className="h-4 w-4 text-primary transition-transform group-hover:translate-x-0.5" />
        </Link>
        <Link
          href="/contact"
          className="group flex items-center gap-3 rounded-2xl border border-border/70 bg-card p-4 shadow-sm transition hover:-translate-y-0.5 hover:border-blue-200 dark:border-blue-900/60 hover:shadow-md"
        >
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-300">
            <CheckCircle2 className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold text-secondary">Need help?</span>
            <span className="mt-0.5 block text-xs text-muted-foreground">Get support without leaving your account.</span>
          </span>
          <ArrowRight className="h-4 w-4 text-primary transition-transform group-hover:translate-x-0.5" />
        </Link>
      </div>

      {loadError && (
        <div role="alert" className="mt-4 flex flex-col gap-3 rounded-2xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 p-4 text-sm text-red-800 dark:text-red-200 sm:flex-row sm:items-center sm:justify-between">
          <p>{loadError}</p>
          <button
            type="button"
            onClick={() => setRetryCount((count) => count + 1)}
            disabled={loading}
            className="inline-flex shrink-0 items-center justify-center rounded-xl bg-red-700 px-3 py-2 font-semibold text-white transition hover:bg-red-800 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {loading ? "Retrying..." : "Try again"}
          </button>
        </div>
      )}

      <div className="mt-9">
        <div className="flex items-center justify-between">
          <h2 className="text-[15px] font-semibold text-primary">Recent transactions</h2>
          <Link
            href="/history"
            className="inline-flex items-center gap-1 text-sm font-medium text-blue-600 dark:text-blue-300 hover:underline"
          >
            View all
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>

        <div className="mt-3.5 overflow-hidden rounded-2xl border border-border/70 bg-card">
          {loading ? (
            <div className="divide-y divide-border/70" aria-busy="true" aria-label="Loading recent transactions">
              {[0, 1, 2].map((i) => (
                <div key={i} className="flex items-center gap-3 p-4">
                  <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
                  <div className="flex-1 space-y-2">
                    <Skeleton className="h-3 w-32" />
                    <Skeleton className="h-2.5 w-20" />
                  </div>
                  <Skeleton className="h-4 w-14" />
                </div>
              ))}
            </div>
          ) : loadError ? (
            <div className="px-5 py-8 text-center text-sm text-muted-foreground">Your recent activity is temporarily unavailable.</div>
          ) : activity.length === 0 ? (
            <div className="flex flex-col items-center gap-2.5 px-6 py-12 text-center">
              <span className="flex h-11 w-11 items-center justify-center rounded-full bg-muted">
                <Clock className="h-5 w-5 text-muted-foreground" />
              </span>
              <p className="text-sm text-muted-foreground">No transactions yet, fund your wallet to get started.</p>
            </div>
          ) : (
            <div className="divide-y divide-border/70">
              {activity.map((item) => {
                if (item.kind === "order") {
                  const order = item.data
                  const { badge, icon: StatusIcon, iconClass } = statusStyle(order.status)
                  return (
                    <div key={item.id} className="flex items-center gap-3 px-4 py-3.5 transition hover:bg-muted/50">
                      <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${iconClass}`}>
                        <StatusIcon className="h-4.5 w-4.5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[13.5px] font-medium text-primary">
                          {order.service_type} · {order.network_or_biller}
                        </p>
                        <p className="text-xs text-secondary">
                          {new Date(order.created_at).toLocaleString()}
                        </p>
                      </div>
                      <div className="shrink-0 text-right">
                        <p className="text-[13.5px] font-medium tabular-nums text-primary">
                          {formatNaira(order.display_amount_kobo ?? order.amount_kobo)}
                        </p>
                        {order.is_free_prize && (
                          <p className="text-[11px] font-medium text-accent">Free prize</p>
                        )}
                        <span className={`mt-0.5 inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${badge}`}>
                          {order.status}
                        </span>
                        <ReceiptButton
                          service={`${order.service_type} · ${order.network_or_biller}`}
                          reference={order.id}
                          amount={formatNaira(order.display_amount_kobo ?? order.amount_kobo)}
                          status={order.status}
                          date={new Date(order.created_at).toLocaleString()}
                        />
                      </div>
                    </div>
                  )
                }

                const tx = item.data
                const isCredit = tx.direction === "credit"
                return (
                  <div key={item.id} className="flex items-center gap-3 px-4 py-3.5 transition hover:bg-muted/50">
                    <span
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${
                        isCredit ? "text-emerald-600 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40" : "text-red-600 dark:text-red-300 bg-red-50 dark:bg-red-950/40"
                      }`}
                    >
                      {isCredit ? <ArrowDownToLine className="h-4.5 w-4.5" /> : <Wallet className="h-4.5 w-4.5" />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13.5px] font-medium text-primary">
                        {WALLET_LABELS[tx.type] ?? tx.type}
                      </p>
                      <p className="text-xs text-secondary">
                        {new Date(tx.created_at).toLocaleString()}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className={`text-[13.5px] font-medium tabular-nums ${isCredit ? "text-emerald-700 dark:text-emerald-300" : "text-primary"}`}>
                        {isCredit ? "+" : "-"}
                        {formatNaira(tx.amount_kobo)}
                      </p>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
    </PullToRefresh>
  )
}
