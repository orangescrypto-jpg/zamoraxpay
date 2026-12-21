// app/(dashboard)/dashboard/services/esim/my/page.tsx
// My eSIMs (Phase 7): every eSIM the user owns, with a live usage bar
// (used vs remaining from /api/esim/my/[id]/usage), provisioning state,
// install link + QR when ready, and a Top-up flow driven by the provider's
// topup-plans. Secrets (activation code / universal link) render only for
// the owner, here.
"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { ResultBanner } from "@/components/ui/result-banner"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { BrandLogo } from "@/components/dashboard/BrandLogo"
import { QRCodeSVG } from "qrcode.react"
import { Copy, Check, ArrowLeft, RefreshCw, PlusCircle, Globe2, Smartphone } from "lucide-react"

interface MyEsim {
  id: string
  packageName: string
  packageType: string
  countryName: string | null
  iccid: string | null
  universalLink: string | null
  activationCode: string | null
  planStatus: number | null
  status: string
  chargedKobo: number
  createdAt: string
  expiresAt: string | null
  topups: MyEsim[]
}

interface Usage {
  initialDataQuantity: number
  initialDataUnit: string
  remainingDataQuantity: number
  remainingDataUnit: string
  usedBytes: number | null
  totalBytes: number | null
  lastUpdatedAt: string | null
}

interface TopupPlan {
  id: string
  name: string
  dataQuantity: number
  dataUnit: string
  validity: number
  validityUnit: string
  priceNgn: number
  packageType: "DATA-ONLY" | "DATA-VOICE-SMS"
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard?.writeText(value)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {}
      }}
      className="shrink-0 rounded border border-border px-2 py-1 text-xs font-medium text-secondary-text hover:bg-muted"
      aria-label={`Copy ${label}`}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  )
}

function UsageBar({ usage }: { usage: Usage }) {
  const total = usage.totalBytes && usage.totalBytes > 0 ? usage.totalBytes : null
  const used = usage.usedBytes != null ? usage.usedBytes : null
  const pct = total && used != null ? Math.min(100, Math.round((used / total) * 100)) : null
  return (
    <div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={pct ?? undefined} aria-valuemin={0} aria-valuemax={100} aria-label="Data usage">
        <div className="h-full rounded-full bg-primary" style={{ width: `${pct ?? 0}%` }} />
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        {usage.remainingDataQuantity} {usage.remainingDataUnit} left of {usage.initialDataQuantity} {usage.initialDataUnit}
        {usage.lastUpdatedAt ? ` - updated ${new Date(usage.lastUpdatedAt).toLocaleTimeString()}` : ""}
      </p>
    </div>
  )
}

export default function MyEsimsPage() {
  const [esims, setEsims] = useState<MyEsim[]>([])
  const [loading, setLoading] = useState(true)
  const [usageByOrder, setUsageByOrder] = useState<Record<string, Usage>>({})
  const [topupFor, setTopupFor] = useState<MyEsim | null>(null)
  const [topupPlans, setTopupPlans] = useState<TopupPlan[]>([])
  const [selectedPlan, setSelectedPlan] = useState<TopupPlan | null>(null)
  const [pin, setPin] = useState("")
  const [buying, setBuying] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string; needsReview?: boolean } | null>(null)
  // How many provisioning polls this page visit has fired (backoff +
  // ceiling for the effect below; resets naturally on remount).
  const pollAttemptRef = useRef(0)

  const authHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token ?? ""}` }
  }, [])

  const load = useCallback(async () => {
    try {
      const headers = await authHeader()
      const res = await fetch("/api/esim/my", { headers })
      const data = await res.json()
      setEsims(data.esims ?? [])
    } catch {
      // Leave whatever we have; the empty state below still renders.
    } finally {
      setLoading(false)
    }
  }, [authHeader])

  useEffect(() => {
    load()
  }, [load])

  // Provisioning poll: a plan_status 0 eSIM flips to ready soon after buy.
  // Backoff discipline instead of a fixed 10s forever-loop: poll every
  // 10s for the first half minute, then every 30s, give up entirely
  // after 15 minutes (the user can always pull-refresh), and never poll
  // when nothing is provisioning. The interval is cleared on unmount
  // and re-armed with the slower delay as attempts accumulate.
  useEffect(() => {
    const provisioning = esims.some((e) => e.status === "provisioning" || e.planStatus === 0)
    if (!provisioning) return
    // ~15 minute ceiling: 3 fast attempts (10s) then 28 slow ones (30s).
    if (pollAttemptRef.current >= 31) return
    const timer = setInterval(() => void load(), pollAttemptRef.current < 3 ? 10_000 : 30_000)
    pollAttemptRef.current += 1
    return () => clearInterval(timer)
  }, [esims, load])

  async function refreshUsage(esim: MyEsim) {
    try {
      const headers = await authHeader()
      const res = await fetch(`/api/esim/my/${esim.id}/usage`, { headers })
      if (!res.ok) return
      const data = await res.json()
      if (data.usage) setUsageByOrder((prev) => ({ ...prev, [esim.id]: data.usage }))
    } catch {}
  }

  async function openTopup(esim: MyEsim) {
    setTopupFor(esim)
    setSelectedPlan(null)
    setTopupPlans([])
    try {
      const headers = await authHeader()
      const res = await fetch(`/api/esim/my/${esim.id}/topup-plans`, { headers })
      const data = await res.json()
      setTopupPlans(data.plans ?? [])
    } catch {}
  }

  async function confirmTopup() {
    if (!topupFor || !selectedPlan || buying) return
    setBuying(true)
    setResult(null)
    try {
      const headers = await authHeader()
      const res = await fetch("/api/esim/topup", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ parentOrderId: topupFor.id, packageId: selectedPlan.id, transactionPin: pin }),
      })
      const data = await res.json()
      setResult({ success: Boolean(data.success), message: data.message ?? data.error ?? "Top-up failed.", needsReview: data.needsReview })
      if (data.success) {
        setSelectedPlan(null)
        setTopupFor(null)
        setPin("")
        void load()
      }
    } catch (err) {
      setResult({ success: false, message: err instanceof Error ? err.message : "Top-up failed. Please try again." })
    } finally {
      setBuying(false)
    }
  }

  return (
    <div className="container max-w-md py-8">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="flex items-center gap-2 text-2xl font-heading font-bold text-secondary-text">
          <Smartphone className="h-6 w-6 text-primary" /> My eSIMs
        </h1>
        <Link href="/dashboard/services/esim" className="inline-flex items-center gap-1 text-xs font-medium text-primary underline">
          <ArrowLeft className="h-3 w-3" /> Buy another
        </Link>
      </div>

      {result && (
        <ResultBanner
          className="mb-4"
          variant={result.needsReview ? "warning" : result.success ? "success" : "error"}
          title={result.needsReview ? "Being checked" : result.success ? "Top-up successful" : "Top-up failed"}
          message={
            result.needsReview
              ? "Your payment went through but the top-up status is unknown. Our team is checking it - do not retry."
              : result.message
          }
          onDismiss={() => setResult(null)}
        />
      )}

      {loading ? (
        <p className="py-8 text-center text-sm text-muted-foreground">Loading your eSIMs...</p>
      ) : esims.length === 0 ? (
        <div className="rounded-2xl border border-border bg-card p-6 text-center">
          <Globe2 className="mx-auto mb-3 h-8 w-8 text-muted-foreground" aria-hidden="true" />
          <p className="text-sm font-semibold text-secondary-text">No eSIMs yet</p>
          <p className="mt-1 text-xs text-muted-foreground">Buy your first travel data bundle and it will appear here.</p>
          <Link href="/dashboard/services/esim" className="mt-4 inline-block rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground">
            Buy an eSIM
          </Link>
        </div>
      ) : (
        <div className="space-y-4">
          {esims.map((esim) => {
            const usage = usageByOrder[esim.id]
            const ready = esim.planStatus === 1 && esim.universalLink
            return (
              <div key={esim.id} className="rounded-2xl border border-border bg-card p-4">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="flex min-w-0 items-center gap-2 text-sm font-semibold text-secondary-text">
                    <BrandLogo name={esim.countryName ?? "Global"} kind="esim" size={26} shape="circle" />
                    <span className="min-w-0">
                      <span className="block truncate">{esim.packageName}</span>
                      <span className="block text-[11px] font-normal text-muted-foreground">{esim.countryName ?? "Global"}</span>
                    </span>
                  </p>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                      esim.status === "success"
                        ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200"
                        : esim.status === "provisioning"
                          ? "bg-sky-100 text-sky-800 dark:bg-sky-900/50 dark:text-sky-200"
                          : esim.status === "needs_review"
                            ? "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200"
                            : "bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200"
                    }`}
                  >
                    {esim.status === "success" ? "Active" : esim.status === "provisioning" ? "Preparing" : esim.status === "needs_review" ? "In review" : esim.status}
                  </span>
                </div>

                {esim.status === "provisioning" && (
                  <p className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
                    <RefreshCw className="h-3 w-3 animate-spin" aria-hidden="true" /> Waiting for the install link - this updates automatically.
                  </p>
                )}
                {esim.status === "needs_review" && (
                  <p className="mb-2 text-xs text-amber-700">Our team is confirming this purchase. Do not buy the same package again.</p>
                )}

                {ready && esim.universalLink && (
                  <div className="mb-3 flex items-center gap-3">
                    <div className="rounded-lg bg-white p-2 shadow-sm">
                      <QRCodeSVG value={esim.universalLink} size={84} level="M" aria-label={`Install QR for ${esim.packageName}`} />
                    </div>
                    <div className="min-w-0 flex-1 space-y-2">
                      {esim.universalLink && (
                        <a
                          href={esim.universalLink}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-lg bg-black px-3 py-1.5 text-xs font-semibold text-white"
                        >
                          Install on iPhone
                        </a>
                      )}
                      {esim.iccid && (
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="min-w-0 truncate font-mono text-muted-foreground">{esim.iccid}</span>
                          <CopyButton value={esim.iccid} label="ICCID" />
                        </div>
                      )}
                      {esim.activationCode && (
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="min-w-0 truncate font-mono text-muted-foreground">{esim.activationCode}</span>
                          <CopyButton value={esim.activationCode} label="activation code" />
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {usage && <UsageBar usage={usage} />}
                {!usage && esim.status === "success" && (
                  <button type="button" onClick={() => refreshUsage(esim)} className="text-xs font-medium text-primary underline">
                    Check data usage
                  </button>
                )}

                {esim.expiresAt && (
                  <p className="mt-2 text-xs text-muted-foreground">Valid until {new Date(esim.expiresAt).toLocaleDateString()}</p>
                )}

                {esim.status === "success" && (
                  <button
                    type="button"
                    onClick={() => openTopup(esim)}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/5 px-3 py-1.5 text-xs font-semibold text-primary hover:bg-primary/10"
                  >
                    <PlusCircle className="h-3.5 w-3.5" /> Top up
                  </button>
                )}

                {esim.topups.length > 0 && (
                  <div className="mt-3 border-t border-border pt-2">
                    <p className="mb-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Top-ups</p>
                    {esim.topups.map((t) => (
                      <p key={t.id} className="text-xs text-muted-foreground">
                        {t.packageName} - {formatNaira(t.chargedKobo)} ({t.status})
                      </p>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* Top-up picker + PIN */}
      <PurchaseReviewDialog
        open={!!topupFor && !!selectedPlan}
        title="Review eSIM top-up"
        description="Confirm the top-up bundle before paying. The provider price is re-quoted live."
        rows={[
          { label: "eSIM", value: topupFor?.packageName ?? "" },
          { label: "Top-up", value: selectedPlan ? `${selectedPlan.dataQuantity} ${selectedPlan.dataUnit} - ${selectedPlan.validity} ${selectedPlan.validityUnit.toLowerCase()}s` : "" },
          { label: "Price", value: selectedPlan ? `${formatNaira(Math.round(selectedPlan.priceNgn * 100))} + markup (shown in your app before charge)` : "" },
        ]}
        confirmLabel="Top up"
        loading={buying}
        onConfirm={confirmTopup}
        onCancel={() => { setTopupFor(null); setSelectedPlan(null); setPin("") }}
      >
        <div className="mt-4">
          <label className="mb-2 block text-sm font-medium text-secondary-text dark:text-foreground">Transaction PIN</label>
          <PinKeypad value={pin} onChange={setPin} disabled={buying} />
        </div>
      </PurchaseReviewDialog>

      {topupFor && !selectedPlan && (
        <div className="fixed inset-0 z-[180] flex items-end justify-center bg-slate-950/55 p-0 backdrop-blur-sm sm:items-center sm:p-4">
          <div className="max-h-[85dvh] w-full max-w-md overflow-y-auto rounded-t-3xl border border-border bg-card p-5 shadow-2xl sm:rounded-3xl">
            <h2 className="mb-1 text-lg font-semibold text-secondary">Choose a top-up bundle</h2>
            <p className="mb-4 text-sm text-muted-foreground">{topupFor.packageName}</p>
            {topupPlans.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">No top-up bundles available for this eSIM right now.</p>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {topupPlans.map((plan) => (
                  <button
                    type="button"
                    key={plan.id}
                    onClick={() => setSelectedPlan(plan)}
                    className="flex flex-col gap-1 rounded-xl border border-border bg-card p-3 text-left transition hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    <span className="text-base font-bold text-secondary-text">{plan.dataQuantity} {plan.dataUnit}</span>
                    <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary self-start">
                      {plan.validity} {plan.validityUnit.toLowerCase()}s
                    </span>
                    <span className="text-sm font-heading font-bold text-primary">{formatNaira(Math.round(plan.priceNgn * 100))}</span>
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              onClick={() => setTopupFor(null)}
              className="mt-4 w-full rounded-xl border border-border px-4 py-2.5 text-sm font-semibold text-secondary hover:bg-muted"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
