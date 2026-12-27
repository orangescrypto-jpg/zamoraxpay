// app/(dashboard)/gifts/create/page.tsx
// Gift creation: a 4-step flow (type, details, summary, PIN) with a
// progress bar, a back arrow on every step, an exact-amount summary with
// the wallet balance, and a success screen with the code, link and share
// buttons. The wallet is debited the moment the gift is created - the
// server refuses (and issues no code) if the balance is short.
"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useAuth } from "@/hooks/useAuth"
import { useWalletBalance } from "@/hooks/useWalletBalance"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { NetworkPicker } from "@/components/dashboard/NetworkPicker"
import { BillerPicker } from "@/components/dashboard/BillerPicker"
import { DataPlanPicker, type SelectedPlan } from "@/components/gift/DataPlanPicker"
import { GIFT_TYPE_LABELS, type GiftType } from "@/lib/giftTypes"

const CABLE_BILLERS = ["DSTV", "GOtv", "StarTimes", "Showmax"]
const DISCOS = ["IKEDC", "EKEDC", "AEDC", "PHEDC", "IBEDC", "KEDCO"]
const EXAM_BODIES = ["WAEC", "NECO", "JAMB", "NABTEB"]
const NETWORKS = ["MTN", "Airtel", "Glo", "9mobile"]

// Cable plan codes are recognized tiers ("compact-plus") or add-ons; same
// readable label the cable page renders (one shared formatter per family).
function cableLabel(code: string, biller: string): string {
  const match = code.match(/^(addon-)?([a-z0-9]+(?:-[a-z0-9]+)*?)(?:-(\d+)d)?$/i)
  if (!match) return `${biller} ${code.split("-").filter(Boolean).map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join(" ")}`
  const [, addonPrefix, base, daysStr] = match
  const words = base.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1))
  const validitySuffix = daysStr ? ` (${daysStr} days)` : ""
  return addonPrefix ? `${biller} ${words.join(" ")} Add-on${validitySuffix}` : `${biller} ${words.join(" ")}${validitySuffix}`
}

const EXAM_PIN_TYPE_KEYS: Record<string, string[]> = {
  WAEC: ["registration", "result_checker"],
  NECO: ["registration", "result_checker"],
  NABTEB: ["registration", "result_checker"],
  JAMB: ["registration", "registration_with_mock", "registration_without_mock", "mock_only", "result_checker"],
}
const EXAM_PIN_LABELS: Record<string, string> = {
  registration: "Registration PIN",
  registration_with_mock: "Registration PIN (with mock)",
  registration_without_mock: "Registration PIN (without mock)",
  mock_only: "Mock Exam Only",
  result_checker: "Result Checker PIN",
}

interface CablePlan {
  planCode: string
  priceKobo: number
  label: string
}
interface ExamPlan {
  planCode: string
  priceKobo: number
}

const TOTAL_STEPS = 4

export default function CreateGiftPage() {
  const router = useRouter()
  const { user } = useAuth()
  const { balanceKobo, loading: balanceLoading, refresh: refreshBalance } = useWalletBalance()

  const [step, setStep] = useState(1)
  const [type, setType] = useState<GiftType | null>(null)
  const [config, setConfig] = useState<{ enabled: Record<string, boolean>; airtimeMinKobo: number; airtimeMaxKobo: number; expiryDays: number; sharedEnabled?: boolean; sharedMaxRecipients?: number } | null>(null)
  const [recipients, setRecipients] = useState(1)
  const [notice, setNotice] = useState<string | null>(null)

  // Details.
  const [amount, setAmount] = useState("")
  const [network, setNetwork] = useState<string>(NETWORKS[0])
  const [plan, setPlan] = useState<SelectedPlan | null>(null)
  const [biller, setBiller] = useState(CABLE_BILLERS[0])
  const [cablePlans, setCablePlans] = useState<CablePlan[]>([])
  const [cablePlansLoading, setCablePlansLoading] = useState(false)
  const [cablePlanCode, setCablePlanCode] = useState("")
  const [disco, setDisco] = useState(DISCOS[0])
  const [meterType, setMeterType] = useState<"prepaid" | "postpaid">("prepaid")
  const [examBody, setExamBody] = useState(EXAM_BODIES[0])
  const [pinType, setPinType] = useState("result_checker")
  const [examPlans, setExamPlans] = useState<ExamPlan[]>([])
  const [quantity, setQuantity] = useState(1)
  const [sharedMessage, setSharedMessage] = useState("")
  const [pin, setPin] = useState("")
  const [loading, setLoading] = useState(false)
  const [confirmPrice, setConfirmPrice] = useState<{ actualPriceKobo: number; message: string } | null>(null)

  // Success.
  const [result, setResult] = useState<{ code: string; amountKobo: number; expiresAt: string } | null>(null)
  const idempotencyKeyRef = useRef<string>("")
  const [copied, setCopied] = useState<"" | "code" | "link">("")

  const authHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token ?? ""}` }
  }, [])

  useEffect(() => {
    authHeader().then(async (headers) => {
      const res = await fetch("/api/gifts/config", { headers })
      const data = await res.json().catch(() => null)
      if (res.ok && data) setConfig(data)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Exact charge preview for flexible-amount gifts (airtime, electricity):
  // the same quote endpoint the buy pages use, so the summary shows the
  // total the wallet will actually be debited.
  const [quote, setQuote] = useState<{ totalKobo: number; convenienceFeeKobo: number } | null>(null)
  useEffect(() => {
    if (step !== 3) return
    const amountKobo = Math.round(parseFloat(amount) * 100)
    if (!type || (type !== "airtime" && type !== "electricity") || !amountKobo || amountKobo <= 0) {
      setQuote(null)
      return
    }
    let active = true
    const handle = setTimeout(async () => {
      try {
        const headers = await authHeader()
        const res = await fetch("/api/vtu/quote", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ serviceType: type === "airtime" ? "airtime" : "electricity", networkOrBiller: type === "airtime" ? "MTN" : disco, amountKobo }),
        })
        const data = await res.json().catch(() => null)
        if (active && res.ok && data?.totalKobo) setQuote({ totalKobo: data.totalKobo, convenienceFeeKobo: data.convenienceFeeKobo })
        else if (active) setQuote(null)
      } catch {
        if (active) setQuote(null)
      }
    }, 400)
    return () => { active = false; clearTimeout(handle) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, amount, type, disco])

  // Cable packages for the chosen biller (same grouped pricing endpoint the
  // cable page uses; cable groups carry exactly one variant each).
  useEffect(() => {
    if (type !== "cable") return
    let active = true
    setCablePlansLoading(true)
    setCablePlanCode("")
    authHeader().then(async (headers) => {
      try {
        const res = await fetch(`/api/pricing?serviceType=cable&networkOrBiller=${encodeURIComponent(biller)}&grouped=1`, { headers })
        const data = await res.json().catch(() => null)
        if (active && res.ok && data?.groups) {
          const plans: CablePlan[] = []
          for (const g of data.groups as { variants: { planCode: string; priceKobo: number }[] }[]) {
            for (const v of g.variants) {
              plans.push({ planCode: v.planCode, priceKobo: v.priceKobo, label: cableLabel(v.planCode, biller) })
            }
          }
          setCablePlans(plans)
        } else if (active) setCablePlans([])
      } finally {
        if (active) setCablePlansLoading(false)
      }
    })
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, biller])

  // Exam PIN prices for the chosen body (plan_code = pin type).
  useEffect(() => {
    if (type !== "exam_pin") return
    let active = true
    authHeader().then(async (headers) => {
      try {
        const res = await fetch(`/api/pricing?serviceType=exam_pin&networkOrBiller=${encodeURIComponent(examBody)}`, { headers })
        const data = await res.json().catch(() => null)
        if (active && res.ok && data?.plans) setExamPlans(data.plans as ExamPlan[])
        else if (active) setExamPlans([])
      } catch {
        if (active) setExamPlans([])
      }
    })
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, examBody])

  const examUnitPrice = useMemo(() => examPlans.find((p) => p.planCode === pinType)?.priceKobo ?? null, [examPlans, pinType])

  // Shared code: one code for several people. Electricity and exam PINs stay single.
  const canShare = type === "airtime" || type === "data" || type === "wallet_fund" || type === "cable"
  const sharedAllowed = canShare && config?.sharedEnabled !== false
  const maxRecipients = config?.sharedMaxRecipients ?? 20
  const peopleCount = sharedAllowed ? Math.max(1, Math.min(maxRecipients, recipients)) : 1

  // The exact amount the wallet will be debited for ONE person.
  const unitChargeKobo = useMemo((): number | null => {
    const amountKobo = Math.round(parseFloat(amount) * 100)
    switch (type) {
      case "airtime":
      case "electricity":
        return quote?.totalKobo ?? (amountKobo > 0 ? amountKobo : null)
      case "wallet_fund":
        return amountKobo > 0 ? amountKobo : null
      case "data":
        return plan?.priceKobo ?? null
      case "cable":
        return cablePlans.find((p) => p.planCode === cablePlanCode)?.priceKobo ?? null
      case "exam_pin":
        return examUnitPrice != null ? examUnitPrice * quantity : null
      default:
        return null
    }
  }, [type, amount, quote, plan, cablePlans, cablePlanCode, examUnitPrice, quantity])

  // Total debited = per-person price x people.
  const chargeKobo = unitChargeKobo != null ? unitChargeKobo * peopleCount : null

  const detailsValid = useMemo(() => {
    const amountKobo = Math.round(parseFloat(amount) * 100)
    switch (type) {
      case "airtime":
        return amountKobo >= (config?.airtimeMinKobo ?? 0) && amountKobo <= (config?.airtimeMaxKobo ?? Infinity)
      case "wallet_fund":
        return amountKobo >= 10000
      case "electricity":
        return amountKobo >= 10000
      case "data":
        return Boolean(plan)
      case "cable":
        return Boolean(cablePlanCode)
      case "exam_pin":
        return examUnitPrice != null && quantity >= 1 && quantity <= 5
      default:
        return false
    }
  }, [type, amount, config, plan, cablePlanCode, examUnitPrice, quantity])

  async function submit(expectedPriceKobo?: number) {
    if (!type || loading) return
    setLoading(true)
    setNotice(null)
    setConfirmPrice(null)
    try {
      if (!idempotencyKeyRef.current) idempotencyKeyRef.current = crypto.randomUUID()
      const headers = await authHeader()
      const amountKobo = Math.round(parseFloat(amount) * 100)
      const res = await fetch("/api/gifts/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          type,
          transactionPin: pin,
          idempotencyKey: idempotencyKeyRef.current,
          expectedPriceKobo,
          amountKobo: type === "airtime" || type === "wallet_fund" || type === "electricity" ? amountKobo : undefined,
          networkOrBiller:
            type === "data" ? network :
            type === "cable" ? biller :
            type === "electricity" ? disco :
            type === "exam_pin" ? examBody :
            null,
          planCode:
            type === "data" ? plan?.planCode :
            type === "cable" ? cablePlanCode :
            type === "electricity" ? meterType :
            type === "exam_pin" ? pinType :
            null,
          planLabel:
            type === "data" ? plan?.label :
            type === "cable" ? cableLabel(cablePlanCode, biller) :
            type === "electricity" ? `${disco} ${meterType}` :
            type === "exam_pin" ? `${EXAM_PIN_LABELS[pinType] ?? pinType}` :
            null,
          quantity: type === "exam_pin" ? quantity : undefined,
          sharedMessage: sharedMessage.trim() || null,
          recipients: peopleCount > 1 ? peopleCount : undefined,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (data.requiresPriceConfirmation) {
        setConfirmPrice({ actualPriceKobo: data.actualPriceKobo, message: data.message ?? "The price changed. Confirm the new price to continue." })
        return
      }
      if (!res.ok || !data.success) {
        throw new Error(data.message ?? data.error ?? "Could not create the gift.")
      }
      setResult({ code: data.code, amountKobo: data.amountKobo, expiresAt: data.expiresAt })
      void refreshBalance()
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not create the gift.")
    } finally {
      setLoading(false)
    }
  }

  function shareTextFor(code: string): string {
    const lines = [
      `You have a gift on ZamoraxPay.`,
      `Open this link to redeem it: ${window.location.origin}/gift/redeem?code=${encodeURIComponent(code)}`,
      `Or enter this code in the app: ${code}`,
    ]
    if (sharedMessage.trim()) lines.unshift(sharedMessage.trim())
    return lines.join(" ")
  }

  function shareCode(what: "whatsapp" | "sms" | "system" | "copy") {
    if (!result) return
    const text = shareTextFor(result.code)
    if (what === "whatsapp") {
      window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank")
    } else if (what === "sms") {
      window.location.href = `sms:?&body=${encodeURIComponent(text)}`
    } else if (what === "system") {
      navigator.share?.({ title: "A gift for you", text, url: `${window.location.origin}/gift/redeem?code=${encodeURIComponent(result.code)}` }).catch(() => {})
    } else {
      navigator.clipboard?.writeText(text).then(() => setCopied("code"))
    }
  }

  function startOver() {
    setType(null)
    setStep(1)
    setAmount("")
    setPlan(null)
    setCablePlanCode("")
    setPinType("result_checker")
    setQuantity(1)
    setRecipients(1)
    setSharedMessage("")
    setPin("")
    setResult(null)
    setConfirmPrice(null)
    setNotice(null)
    idempotencyKeyRef.current = ""
    setCopied("")
  }

  // ── Success screen ──────────────────────────────────────────────────────
  if (result) {
    const link = `${window.location.origin}/gift/redeem?code=${encodeURIComponent(result.code)}`
    return (
      <div className="container max-w-md py-8">
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-5 text-center dark:border-emerald-900/60 dark:bg-emerald-950/40">
          <p className="text-3xl">🎁</p>
          <h1 className="mt-2 text-xl font-heading font-bold text-secondary-text">Gift created</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {formatNaira(result.amountKobo)} was deducted from your wallet. {peopleCount > 1 ? `This one code can be redeemed by ${peopleCount} people, once each. ` : ""}The code expires on {String(result.expiresAt).slice(0, 10)} and anything unredeemed refunds to you automatically.
          </p>
          <div className="mt-4 flex items-center justify-between gap-2 rounded-lg bg-white px-4 py-3 dark:bg-card">
            <span className="font-mono text-lg tracking-widest">{result.code}</span>
            <button
              type="button"
              onClick={() => { navigator.clipboard?.writeText(result.code); setCopied("code") }}
              className="shrink-0 rounded-md border border-border px-3 py-1.5 text-xs font-medium"
            >
              {copied === "code" ? "Copied" : "Copy"}
            </button>
          </div>
          <div className="mt-3 rounded-lg bg-white px-4 py-3 text-left dark:bg-card">
            <p className="text-xs text-muted-foreground">Shareable link</p>
            <p className="mt-1 break-all font-mono text-xs">{link}</p>
          </div>
          <div className="mt-4 grid grid-cols-2 gap-2">
            <button type="button" onClick={() => shareCode("whatsapp")} className="rounded-md bg-[#25D366] py-2 text-sm font-medium text-white">WhatsApp</button>
            <button type="button" onClick={() => shareCode("sms")} className="rounded-md border border-border py-2 text-sm font-medium">SMS</button>
            <button type="button" onClick={() => shareCode("system")} className="rounded-md border border-border py-2 text-sm font-medium">Share</button>
            <button type="button" onClick={() => shareCode("copy")} className="rounded-md border border-border py-2 text-sm font-medium">{copied === "code" ? "Copied" : "Copy message"}</button>
          </div>
        </div>
        <div className="mt-6 grid grid-cols-2 gap-3">
          <button type="button" onClick={startOver} className="rounded-md border border-border py-2.5 text-sm font-medium">Create another</button>
          <Link href="/gifts" className="rounded-md bg-primary py-2.5 text-center text-sm font-medium text-primary-foreground">Back to Gifts</Link>
        </div>
      </div>
    )
  }

  // ── Step flow ───────────────────────────────────────────────────────────
  const typeCards: { type: GiftType; description: string }[] = [
    { type: "airtime", description: "Any network can redeem." },
    { type: "data", description: "One network and plan." },
    { type: "wallet_fund", description: "Goes straight to their wallet." },
    { type: "cable", description: "DSTV, GOtv, StarTimes, Showmax." },
    { type: "electricity", description: "One DISCO, meter type and amount." },
    { type: "exam_pin", description: "WAEC, NECO, JAMB, NABTEB." },
  ]

  return (
    <div className="container max-w-md py-8">
      <div className="mb-4 flex items-center gap-2">
        <button type="button" onClick={() => (step === 1 ? router.back() : setStep(step - 1))} aria-label="Go back"
          className="flex h-9 w-9 items-center justify-center rounded-md border border-border text-secondary-text">
          ←
        </button>
        <h1 className="text-xl font-heading font-bold text-secondary-text">Create a Gift</h1>
      </div>

      {/* Two ways to give: one shared code (this page) or many separate codes (bulk). */}
      <div className="mb-4 grid grid-cols-2 gap-1 rounded-lg bg-muted p-1 text-sm font-medium">
        <span className="rounded-md bg-white py-2 text-center text-secondary-text shadow-sm dark:bg-card">Shared code</span>
        <Link href="/gifts/bulk?tab=bulk" className="rounded-md py-2 text-center text-muted-foreground">Bulk codes</Link>
      </div>

      {/* Progress: "Step 2 of 4" with a bar */}
      <div className="mb-6">
        <p className="mb-1 text-xs font-medium text-muted-foreground">Step {step} of {TOTAL_STEPS}</p>
        <div className="h-1.5 w-full rounded-full bg-muted">
          <div className="h-1.5 rounded-full bg-primary transition-all" style={{ width: `${(step / TOTAL_STEPS) * 100}%` }} />
        </div>
      </div>

      {notice && <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">{notice}</div>}
      {confirmPrice && (
        <div className="mb-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <p className="mb-2">{confirmPrice.message}</p>
          <div className="flex gap-2">
            <button type="button" onClick={() => submit(confirmPrice.actualPriceKobo)} disabled={loading}
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50">
              {loading ? "Processing..." : `Confirm ${formatNaira(confirmPrice.actualPriceKobo)}`}
            </button>
            <button type="button" onClick={() => setConfirmPrice(null)} className="rounded-md border border-amber-300 px-3 py-1.5 text-xs font-medium text-amber-900">Cancel</button>
          </div>
        </div>
      )}

      {step === 1 && (
        <div className="grid grid-cols-2 gap-3">
          {typeCards.map((card) => {
            const enabled = config ? config.enabled[card.type] !== false : true
            return (
              <button
                key={card.type}
                type="button"
                disabled={!enabled}
                onClick={() => { setType(card.type); setStep(2) }}
                className={`rounded-xl border p-4 text-left transition active:scale-[0.98] ${enabled ? "border-border bg-white dark:bg-card" : "border-border/50 bg-muted/40 opacity-50"}`}
              >
                <p className="font-semibold text-secondary-text">{GIFT_TYPE_LABELS[card.type]}</p>
                <p className="mt-1 text-xs text-muted-foreground">{enabled ? card.description : "Currently unavailable."}</p>
              </button>
            )
          })}
        </div>
      )}

      {step === 2 && type && (
        <div className="space-y-4">
          {(type === "airtime" || type === "wallet_fund" || type === "electricity") && (
            <div>
              <label className="mb-1 block text-sm font-medium text-secondary-text">
                {type === "airtime" ? "Airtime amount" : type === "wallet_fund" ? "Amount to give" : "Electricity amount"}
              </label>
              <input
                required
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))}
                placeholder={type === "airtime" ? "500" : "200"}
                className="w-full rounded-md border border-border px-3 py-2 text-sm"
              />
              {type === "airtime" && config && (
                <p className="mt-1 text-xs text-muted-foreground">Between {formatNaira(config.airtimeMinKobo)} and {formatNaira(config.airtimeMaxKobo)}. Any network can redeem.</p>
              )}
              {type === "wallet_fund" && <p className="mt-1 text-xs text-muted-foreground">The amount lands straight in their wallet when they redeem. Minimum {formatNaira(10000)}.</p>}
            </div>
          )}

          {type === "electricity" && (
            <>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary-text">Electricity distributor</label>
                <BillerPicker options={DISCOS.map((d) => ({ value: d, label: d }))} value={disco} onChange={setDisco} logoKind="disco" columns={3} ariaLabel="Electricity distributor" />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary-text">Meter type</label>
                <div className="grid grid-cols-2 gap-2">
                  {(["prepaid", "postpaid"] as const).map((t) => (
                    <button key={t} type="button" onClick={() => setMeterType(t)}
                      className={`rounded-md border py-2 text-sm font-medium capitalize ${meterType === t ? "border-primary bg-primary/10 text-primary" : "border-border text-secondary-text"}`}>
                      {t}
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">The person redeeming will enter their meter number.</p>
              </div>
            </>
          )}

          {type === "data" && (
            <>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary-text">Network</label>
                <NetworkPicker value={network} onChange={setNetwork} ariaLabel="Select a network" />
                <p className="mt-1 text-xs text-muted-foreground">This gift works for this network only. The redeemer must enter a {network} number.</p>
              </div>
              <DataPlanPicker network={network} value={plan} onPlanChange={setPlan} />
            </>
          )}

          {type === "cable" && (
            <>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary-text">Cable provider</label>
                <BillerPicker options={CABLE_BILLERS.map((b) => ({ value: b, label: b }))} value={biller} onChange={setBiller} logoKind="cable" columns={4} ariaLabel="Cable provider" />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary-text">Package</label>
                {cablePlansLoading ? (
                  <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary-text/60">Loading packages…</div>
                ) : cablePlans.length === 0 ? (
                  <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary-text/60">No packages configured for {biller} yet.</div>
                ) : (
                  <div role="radiogroup" aria-label="Cable package" className="space-y-2">
                    {cablePlans.map((p) => (
                      <button
                        key={p.planCode}
                        type="button"
                        onClick={() => setCablePlanCode(p.planCode)}
                        className={`flex w-full items-center justify-between rounded-md border px-3 py-2 text-left text-sm ${cablePlanCode === p.planCode ? "border-primary bg-primary/10" : "border-border"}`}
                      >
                        <span>{p.label}</span>
                        <span className="font-medium">{formatNaira(p.priceKobo)}</span>
                      </button>
                    ))}
                  </div>
                )}
                <p className="mt-1 text-xs text-muted-foreground">The person redeeming will enter their smartcard number.</p>
              </div>
            </>
          )}

          {type === "exam_pin" && (
            <>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary-text">Exam body</label>
                <BillerPicker options={EXAM_BODIES.map((b) => ({ value: b, label: b }))} value={examBody} onChange={(b) => { setExamBody(b); setPinType("registration") }} logoKind="exam" columns={4} ariaLabel="Exam body" />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary-text">PIN type</label>
                <div className="grid grid-cols-2 gap-2">
                  {EXAM_PIN_TYPE_KEYS[examBody].map((t) => (
                    <button key={t} type="button" onClick={() => setPinType(t)}
                      className={`rounded-md border py-2 text-xs font-medium ${pinType === t ? "border-primary bg-primary/10 text-primary" : "border-border text-secondary-text"}`}>
                      {EXAM_PIN_LABELS[t] ?? t}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary-text">Quantity (1 to 5)</label>
                <input
                  type="number"
                  min={1}
                  max={5}
                  value={quantity}
                  onChange={(e) => setQuantity(Math.max(1, Math.min(5, parseInt(e.target.value, 10) || 1)))}
                  className="w-full rounded-md border border-border px-3 py-2 text-sm"
                />
              </div>
              <p className="text-xs text-muted-foreground">No number needed. The PINs are shown to whoever redeems the code.</p>
            </>
          )}

          {sharedAllowed && (
            <div>
              <label className="mb-1 block text-sm font-medium text-secondary-text">How many people can redeem this code?</label>
              <div className="flex items-center gap-3">
                <button type="button" onClick={() => setRecipients(Math.max(1, peopleCount - 1))} className="h-10 w-10 rounded-md border border-border text-lg">-</button>
                <input
                  inputMode="numeric"
                  value={peopleCount}
                  onChange={(e) => setRecipients(Math.max(1, Math.min(maxRecipients, parseInt(e.target.value.replace(/\D/g, ""), 10) || 1)))}
                  className="w-20 rounded-md border border-border px-3 py-2 text-center text-sm"
                />
                <button type="button" onClick={() => setRecipients(Math.min(maxRecipients, peopleCount + 1))} className="h-10 w-10 rounded-md border border-border text-lg">+</button>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                One code, {peopleCount} {peopleCount === 1 ? "person" : "people"}, each can redeem once (up to {maxRecipients}).
                {unitChargeKobo != null && peopleCount > 1 ? ` ${formatNaira(unitChargeKobo)} x ${peopleCount} = ${formatNaira(unitChargeKobo * peopleCount)}.` : ""}
              </p>
            </div>
          )}

          <div>
            <label className="mb-1 block text-sm font-medium text-secondary-text">Message (optional)</label>
            <input
              value={sharedMessage}
              onChange={(e) => setSharedMessage(e.target.value.slice(0, 140))}
              placeholder="Happy birthday! Enjoy."
              className="w-full rounded-md border border-border px-3 py-2 text-sm"
            />
          </div>

          <button
            type="button"
            disabled={!detailsValid}
            onClick={() => setStep(3)}
            className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            Continue
          </button>
        </div>
      )}

      {step === 3 && type && (
        <div className="space-y-4">
          <div className="rounded-xl border border-border p-4 text-sm">
            <p className="font-semibold text-secondary-text">Gift summary</p>
            <dl className="mt-3 space-y-2">
              <div className="flex justify-between">
                <dt className="text-muted-foreground">Gift</dt>
                <dd className="font-medium">
                  {type === "data" ? `${network} ${plan?.label ?? ""}` :
                    type === "cable" ? cableLabel(cablePlanCode, biller) :
                    type === "electricity" ? `${disco} ${meterType} meter` :
                    type === "exam_pin" ? `${examBody} ${EXAM_PIN_LABELS[pinType] ?? pinType}${quantity > 1 ? ` x ${quantity}` : ""}` :
                    type === "airtime" ? "Airtime" : "Wallet credit"}
                </dd>
              </div>
              {peopleCount > 1 && unitChargeKobo != null && (
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">People x price each</dt>
                  <dd className="font-medium">{peopleCount} x {formatNaira(unitChargeKobo)}</dd>
                </div>
              )}
              {(type === "airtime" || type === "electricity") && quote && (
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">Service fee</dt>
                  <dd className="font-medium">{formatNaira(quote.convenienceFeeKobo)}</dd>
                </div>
              )}
              <div className="flex justify-between border-t border-border pt-2">
                <dt className="text-muted-foreground">Deducted from your wallet</dt>
                <dd className="font-bold">{chargeKobo != null ? formatNaira(chargeKobo) : "Select details first"}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted-foreground">Wallet balance</dt>
                <dd className="font-medium">{balanceLoading ? "..." : formatNaira(balanceKobo)}</dd>
              </div>
              {config && chargeKobo != null && (
                <p className="text-xs text-muted-foreground">If it is not fully redeemed within {config.expiryDays} days, the unused part of the {formatNaira(chargeKobo)} returns to your wallet automatically.</p>
              )}
            </dl>
            {chargeKobo != null && balanceKobo > 0 && chargeKobo > balanceKobo && (
              <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
                Your balance is not enough for this gift. You are short {formatNaira(chargeKobo - balanceKobo)}.{" "}
                <Link href="/wallet" className="font-semibold underline">Fund your wallet</Link>
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={chargeKobo == null}
            onClick={() => setStep(4)}
            className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            Continue to PIN
          </button>
        </div>
      )}

      {step === 4 && (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">Enter your transaction PIN to pay {chargeKobo != null ? formatNaira(chargeKobo) : ""} and create this gift.</p>
          {user && !user.hasTransactionPin ? (
            <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
              You need to set a transaction PIN first.{" "}
              <Link href="/settings" className="font-medium underline">Set your PIN in Settings</Link>
            </div>
          ) : (
            <>
              <PinKeypad value={pin} onChange={setPin} disabled={loading} />
              <button
                type="button"
                disabled={loading || pin.length < 4 || chargeKobo == null}
                onClick={() => submit(chargeKobo ?? undefined)}
                className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
              >
                {loading ? "Processing..." : chargeKobo != null ? `Pay ${formatNaira(chargeKobo)} and create gift` : "Create gift"}
              </button>
              <p className="text-center text-xs text-muted-foreground">The amount is deducted immediately. The code is created only after the payment succeeds.</p>
            </>
          )}
        </div>
      )}
    </div>
  )
}
