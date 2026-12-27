// app/(dashboard)/gifts/bulk/page.tsx
// Bulk gift codes (giveaways): pick a type (airtime, data, wallet fund, or
// one cable package), a value or plan and a quantity, see the total cost
// and balance before confirming, pay ONCE for the whole batch
// (ZPGIFTBATCH-<batchId>), and land on the batch page with every code.
"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useWalletBalance } from "@/hooks/useWalletBalance"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { NetworkPicker } from "@/components/dashboard/NetworkPicker"
import { BillerPicker } from "@/components/dashboard/BillerPicker"
import { DataPlanPicker, type SelectedPlan } from "@/components/gift/DataPlanPicker"
import { GIFT_TYPE_LABELS, type GiftType } from "@/lib/giftTypes"

const CABLE_BILLERS = ["DSTV", "GOtv", "StarTimes", "Showmax"]
const NETWORKS = ["MTN", "Airtel", "Glo", "9mobile"]
const BULK_TYPES: GiftType[] = ["airtime", "data", "wallet_fund", "cable"]

function cableLabel(code: string, biller: string): string {
  const match = code.match(/^(addon-)?([a-z0-9]+(?:-[a-z0-9]+)*?)(?:-(\d+)d)?$/i)
  if (!match) return `${biller} ${code}`
  const [, addonPrefix, base, daysStr] = match
  const words = base.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1))
  const validitySuffix = daysStr ? ` (${daysStr} days)` : ""
  return addonPrefix ? `${biller} ${words.join(" ")} Add-on${validitySuffix}` : `${biller} ${words.join(" ")}${validitySuffix}`
}

interface BatchRow {
  id: string
  type: string
  label: string | null
  shared_message: string | null
  quantity: number
  unit_amount_kobo: number
  total_debited_kobo: number
  network_or_biller: string | null
  plan_label: string | null
  status: string
  created_at: string
  codes_total: number
  codes_redeemed: number
  codes_open: number
}

export default function BulkGiftsPage() {
  const router = useRouter()
  const { balanceKobo, refresh: refreshBalance } = useWalletBalance()
  const [mode, setMode] = useState<"list" | "create">("list")
  const [kind, setKind] = useState<"shared" | "bulk">("shared")
  const [sharedMax, setSharedMax] = useState(20)
  const [sharedResult, setSharedResult] = useState<{ code: string; amountKobo: number; expiresAt: string } | null>(null)
  const [quote, setQuote] = useState<{ totalKobo: number } | null>(null)
  const idempotencyKeyRef = useRef<string>("")
  const [batches, setBatches] = useState<BatchRow[]>([])
  const [loading, setLoading] = useState(true)
  const [notice, setNotice] = useState<string | null>(null)

  // Create form.
  const [type, setType] = useState<GiftType>("airtime")
  const [amount, setAmount] = useState("")
  const [network, setNetwork] = useState(NETWORKS[0])
  const [plan, setPlan] = useState<SelectedPlan | null>(null)
  const [biller, setBiller] = useState(CABLE_BILLERS[0])
  const [cablePlans, setCablePlans] = useState<{ planCode: string; priceKobo: number; label: string }[]>([])
  const [cablePlanCode, setCablePlanCode] = useState("")
  const [quantity, setQuantity] = useState(5)
  const [label, setLabel] = useState("")
  const [sharedMessage, setSharedMessage] = useState("")
  const [pin, setPin] = useState("")
  const [showPin, setShowPin] = useState(false)
  const [creating, setCreating] = useState(false)
  const [confirmPrice, setConfirmPrice] = useState<{ actualUnitPriceKobo: number } | null>(null)

  const authHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token ?? ""}` }
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const headers = await authHeader()
      const res = await fetch("/api/gifts/bulk", { headers })
      const data = await res.json().catch(() => ({}))
      if (res.ok) setBatches(data.batches ?? [])
    } finally {
      setLoading(false)
    }
  }, [authHeader])

  useEffect(() => { load() }, [load])

  // Opens on "Shared code" unless the link asks for the bulk tab.
  useEffect(() => {
    try {
      if (new URLSearchParams(window.location.search).get("tab") === "bulk") setKind("bulk")
    } catch {}
  }, [])

  useEffect(() => {
    authHeader().then(async (headers) => {
      try {
        const res = await fetch("/api/gifts/config", { headers })
        const data = await res.json().catch(() => null)
        if (res.ok && data?.sharedMaxRecipients) setSharedMax(Number(data.sharedMaxRecipients))
      } catch {}
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Exact airtime charge (includes the service fee), same quote the buy pages use.
  useEffect(() => {
    const amountKobo = Math.round(parseFloat(amount) * 100)
    if (type !== "airtime" || !amountKobo || amountKobo <= 0) { setQuote(null); return }
    let active = true
    const handle = setTimeout(async () => {
      try {
        const headers = await authHeader()
        const res = await fetch("/api/vtu/quote", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ serviceType: "airtime", networkOrBiller: "MTN", amountKobo }),
        })
        const data = await res.json().catch(() => null)
        if (active && res.ok && data?.totalKobo) setQuote({ totalKobo: data.totalKobo })
        else if (active) setQuote(null)
      } catch { if (active) setQuote(null) }
    }, 400)
    return () => { active = false; clearTimeout(handle) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, amount])

  // Cable packages for the chosen biller.
  useEffect(() => {
    if (type !== "cable") return
    let active = true
    setCablePlanCode("")
    authHeader().then(async (headers) => {
      try {
        const res = await fetch(`/api/pricing?serviceType=cable&networkOrBiller=${encodeURIComponent(biller)}&grouped=1`, { headers })
        const data = await res.json().catch(() => null)
        if (active && res.ok && data?.groups) {
          const plans: { planCode: string; priceKobo: number; label: string }[] = []
          for (const g of data.groups as { variants: { planCode: string; priceKobo: number }[] }[]) {
            for (const v of g.variants) plans.push({ planCode: v.planCode, priceKobo: v.priceKobo, label: cableLabel(v.planCode, biller) })
          }
          setCablePlans(plans)
        } else if (active) setCablePlans([])
      } finally { if (active) void 0 }
    })
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, biller])

  const unitKobo = useMemo((): number | null => {
    const amountKobo = Math.round(parseFloat(amount) * 100)
    switch (type) {
      case "airtime":
        return quote?.totalKobo ?? (amountKobo > 0 ? amountKobo : null)
      case "wallet_fund":
        return amountKobo > 0 ? amountKobo : null
      case "data":
        return plan?.priceKobo ?? null
      case "cable":
        return cablePlans.find((p) => p.planCode === cablePlanCode)?.priceKobo ?? null
      default:
        return null
    }
  }, [type, amount, quote, plan, cablePlans, cablePlanCode])

  const totalKobo = unitKobo != null ? unitKobo * quantity : null
  const maxQuantity = kind === "shared" ? sharedMax : 100
  const minQuantity = kind === "shared" ? 1 : 2
  const detailsValid = unitKobo != null && quantity >= minQuantity && quantity <= maxQuantity

  async function createShared(expectedTotalKobo?: number) {
    if (!detailsValid || creating) return
    setCreating(true)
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
          recipients: quantity,
          sharedMessage: sharedMessage.trim() || null,
          expectedPriceKobo: expectedTotalKobo,
          amountKobo: type === "airtime" || type === "wallet_fund" ? amountKobo : undefined,
          networkOrBiller: type === "data" ? network : type === "cable" ? biller : null,
          planCode: type === "data" ? plan?.planCode : type === "cable" ? cablePlanCode : null,
          planLabel: type === "data" ? plan?.label : type === "cable" ? cableLabel(cablePlanCode, biller) : null,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (data.requiresPriceConfirmation) {
        setConfirmPrice({ actualUnitPriceKobo: Math.round(data.actualPriceKobo / quantity) })
        setNotice(data.message ?? "The price changed. Confirm the new price to continue.")
        return
      }
      if (!res.ok || !data.success) throw new Error(data.message ?? data.error ?? "Could not create the shared code.")
      void refreshBalance()
      setSharedResult({ code: data.code, amountKobo: data.amountKobo, expiresAt: data.expiresAt })
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not create the shared code.")
    } finally {
      setCreating(false)
    }
  }

  function submitCreate(expectedUnit?: number) {
    if (kind === "shared") return createShared(expectedUnit != null ? expectedUnit * quantity : undefined)
    return createBatch(expectedUnit)
  }

  function resetForm() {
    setSharedResult(null)
    setMode("list")
    setShowPin(false)
    setPin("")
    setAmount("")
    setPlan(null)
    setCablePlanCode("")
    setSharedMessage("")
    setLabel("")
    setConfirmPrice(null)
    setNotice(null)
    idempotencyKeyRef.current = ""
  }

  async function createBatch(expectedUnitPriceKobo?: number) {
    if (!detailsValid || creating) return
    setCreating(true)
    setNotice(null)
    setConfirmPrice(null)
    try {
      const headers = await authHeader()
      const amountKobo = Math.round(parseFloat(amount) * 100)
      const res = await fetch("/api/gifts/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          type,
          transactionPin: pin,
          quantity,
          label: label.trim() || null,
          sharedMessage: sharedMessage.trim() || null,
          amountKobo: type === "airtime" || type === "wallet_fund" ? amountKobo : undefined,
          networkOrBiller: type === "data" ? network : type === "cable" ? biller : null,
          planCode: type === "data" ? plan?.planCode : type === "cable" ? cablePlanCode : null,
          planLabel: type === "data" ? plan?.label : type === "cable" ? cableLabel(cablePlanCode, biller) : null,
          expectedUnitPriceKobo,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (data.requiresPriceConfirmation) {
        setConfirmPrice({ actualUnitPriceKobo: data.actualUnitPriceKobo })
        setNotice(data.message ?? "The price per code changed. Confirm the new price to continue.")
        return
      }
      if (!res.ok || !data.success) {
        throw new Error(data.message ?? data.error ?? "Could not create the batch.")
      }
      void refreshBalance()
      router.push(`/gifts/batches/${data.batchId}`)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not create the batch.")
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="container max-w-md py-8">
      <div className="mb-4 grid grid-cols-2 gap-1 rounded-lg bg-muted p-1 text-sm font-medium">
        <button type="button" onClick={() => { setKind("shared"); setMode("list"); setShowPin(false); setPin(""); setNotice(null) }}
          className={`rounded-md py-2 text-center ${kind === "shared" ? "bg-white text-secondary-text shadow-sm dark:bg-card" : "text-muted-foreground"}`}>Shared code</button>
        <button type="button" onClick={() => { setKind("bulk"); setMode("list"); setShowPin(false); setPin(""); setNotice(null) }}
          className={`rounded-md py-2 text-center ${kind === "bulk" ? "bg-white text-secondary-text shadow-sm dark:bg-card" : "text-muted-foreground"}`}>Bulk codes</button>
      </div>
      <button type="button" onClick={() => (mode === "create" ? setMode("list") : router.back())} className="mb-2 text-sm font-medium text-primary underline">
        {mode === "create" ? "Back to my batches" : "Back"}
      </button>
      <h1 className="mb-2 text-2xl font-heading font-bold text-secondary-text">{kind === "shared" ? "Shared Gift Code" : "Bulk Gift Codes"}</h1>
      <p className="mb-6 text-sm text-muted-foreground">
        {kind === "shared"
          ? "Create ONE code that several people can redeem, once each. You pay once for everyone."
          : "Create many gift codes at once for a giveaway. You pay once for the whole batch and get every code to share."}
      </p>

      {notice && <div className="mb-4 rounded-md border border-border bg-muted/40 p-3 text-sm text-secondary-text">{notice}</div>}

      {sharedResult ? (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-5 text-center dark:border-emerald-900/60 dark:bg-emerald-950/40">
          <p className="text-3xl">🎁</p>
          <h2 className="mt-2 text-xl font-heading font-bold text-secondary-text">Shared code created</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {formatNaira(sharedResult.amountKobo)} was deducted. This one code can be redeemed by {quantity} {quantity === 1 ? "person" : "people"}, once each. Anything unused refunds to you after {String(sharedResult.expiresAt).slice(0, 10)}.
          </p>
          <div className="mt-4 flex items-center justify-between gap-2 rounded-lg bg-white px-4 py-3 dark:bg-card">
            <span className="font-mono text-lg tracking-widest">{sharedResult.code}</span>
            <button type="button" onClick={() => navigator.clipboard?.writeText(sharedResult.code)} className="shrink-0 rounded-md border border-border px-3 py-1.5 text-xs font-medium">Copy</button>
          </div>
          <div className="mt-4 grid grid-cols-2 gap-2">
            <button type="button" onClick={() => window.open(`https://wa.me/?text=${encodeURIComponent(`${sharedMessage.trim() ? sharedMessage.trim() + " " : ""}You have a gift on ZamoraxPay. Open this link to redeem it: ${window.location.origin}/gift/redeem?code=${encodeURIComponent(sharedResult.code)} Or enter this code in the app: ${sharedResult.code}`)}`, "_blank")}
              className="rounded-md bg-[#25D366] py-2 text-sm font-medium text-white">WhatsApp</button>
            <button type="button" onClick={() => navigator.clipboard?.writeText(`${window.location.origin}/gift/redeem?code=${encodeURIComponent(sharedResult.code)}`)}
              className="rounded-md border border-border py-2 text-sm font-medium">Copy link</button>
          </div>
          <div className="mt-4 grid grid-cols-2 gap-3">
            <button type="button" onClick={resetForm} className="rounded-md border border-border py-2.5 text-sm font-medium">Create another</button>
            <Link href="/gifts" className="rounded-md bg-primary py-2.5 text-center text-sm font-medium text-primary-foreground">My Gifts</Link>
          </div>
        </div>
      ) : mode === "list" ? (
        <>
          <button type="button" onClick={() => setMode("create")} className="mb-6 w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground">
            {kind === "shared" ? "Create a shared code" : "Create a new batch"}
          </button>
          {kind === "shared" ? (
            <div className="rounded-lg border border-border px-4 py-6 text-center text-sm text-muted-foreground">
              Your shared codes and how many people used each one are listed in <Link href="/gifts" className="font-medium text-primary underline">My Gifts</Link>.
            </div>
          ) : loading ? (
            <div className="space-y-3">{[1, 2].map((i) => <div key={i} className="h-20 animate-pulse rounded-lg bg-muted" />)}</div>
          ) : batches.length === 0 ? (
            <div className="rounded-lg border border-border px-4 py-8 text-center text-sm text-muted-foreground">No batches yet.</div>
          ) : (
            <div className="space-y-3">
              {batches.map((b) => (
                <Link key={b.id} href={`/gifts/batches/${b.id}`} className="block rounded-lg border border-border bg-white p-4 text-sm dark:bg-card">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-medium">{b.label ?? `${GIFT_TYPE_LABELS[b.type as GiftType] ?? b.type} batch`}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {GIFT_TYPE_LABELS[b.type as GiftType] ?? b.type}
                        {b.plan_label ? ` - ${b.plan_label}` : ""}
                        {b.network_or_biller && !b.plan_label ? ` - ${b.network_or_biller}` : ""} · {formatNaira(b.unit_amount_kobo)} each
                      </p>
                    </div>
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium capitalize ${b.status === "active" ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>{b.status}</span>
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {b.codes_total} codes · {b.codes_redeemed} redeemed · {b.codes_open} still open · total {formatNaira(b.total_debited_kobo)}
                  </p>
                </Link>
              ))}
            </div>
          )}
        </>
      ) : (
        <div className="space-y-4">
          <div>
            <label className="mb-1 block text-sm font-medium text-secondary-text">What are you giving?</label>
            <div className="grid grid-cols-2 gap-2">
              {BULK_TYPES.map((t) => (
                <button key={t} type="button" onClick={() => setType(t)}
                  className={`rounded-md border py-2 text-sm font-medium ${type === t ? "border-primary bg-primary/10 text-primary" : "border-border text-secondary-text"}`}>
                  {GIFT_TYPE_LABELS[t]}
                </button>
              ))}
            </div>
          </div>

          {(type === "airtime" || type === "wallet_fund") && (
            <div>
              <label className="mb-1 block text-sm font-medium text-secondary-text">{type === "airtime" ? "Airtime amount per code" : "Wallet amount per code"}</label>
              <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} placeholder="200"
                className="w-full rounded-md border border-border px-3 py-2 text-sm" />
            </div>
          )}

          {type === "data" && (
            <>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary-text">Network</label>
                <NetworkPicker value={network} onChange={setNetwork} ariaLabel="Select a network" />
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
                <label className="mb-1 block text-sm font-medium text-secondary-text">One package for the whole batch</label>
                {cablePlans.length === 0 ? (
                  <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary-text/60">Loading packages…</div>
                ) : (
                  <div className="space-y-2">
                    {cablePlans.map((p) => (
                      <button key={p.planCode} type="button" onClick={() => setCablePlanCode(p.planCode)}
                        className={`flex w-full items-center justify-between rounded-md border px-3 py-2 text-left text-sm ${cablePlanCode === p.planCode ? "border-primary bg-primary/10" : "border-border"}`}>
                        <span>{p.label}</span>
                        <span className="font-medium">{formatNaira(p.priceKobo)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          <div>
            <label className="mb-1 block text-sm font-medium text-secondary-text">{kind === "shared" ? "How many people can redeem this code?" : "How many codes?"}</label>
            <input type="number" min={minQuantity} max={maxQuantity} value={quantity}
              onChange={(e) => setQuantity(Math.max(minQuantity, Math.min(maxQuantity, parseInt(e.target.value, 10) || minQuantity)))}
              className="w-full rounded-md border border-border px-3 py-2 text-sm" />
            <p className="mt-1 text-xs text-muted-foreground">
              {kind === "shared"
                ? `Between 1 and ${maxQuantity}. You get one code. Each person can redeem it once.`
                : "Between 2 and 100. The exact cap depends on your account tier."}
            </p>
          </div>

          {kind === "bulk" && (
            <div>
              <label className="mb-1 block text-sm font-medium text-secondary-text">Batch label (optional)</label>
              <input value={label} onChange={(e) => setLabel(e.target.value.slice(0, 80))} placeholder="Staff end of year giveaway"
                className="w-full rounded-md border border-border px-3 py-2 text-sm" />
            </div>
          )}

          <div>
            <label className="mb-1 block text-sm font-medium text-secondary-text">{kind === "shared" ? "Message (optional)" : "Message shared with every code (optional)"}</label>
            <input value={sharedMessage} onChange={(e) => setSharedMessage(e.target.value.slice(0, 140))} placeholder="Thank you for your support!"
              className="w-full rounded-md border border-border px-3 py-2 text-sm" />
          </div>

          <div className="rounded-xl border border-border p-4 text-sm">
            <dl className="space-y-2">
              <div className="flex justify-between">
                <dt className="text-muted-foreground">{kind === "shared" ? "Value per person" : "Value per code"}</dt>
                <dd className="font-medium">{unitKobo != null ? formatNaira(unitKobo) : "Select details first"}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted-foreground">{kind === "shared" ? "People" : "Codes"}</dt>
                <dd className="font-medium">{quantity}</dd>
              </div>
              <div className="flex justify-between border-t border-border pt-2">
                <dt className="text-muted-foreground">Total, deducted once</dt>
                <dd className="font-bold">{totalKobo != null ? formatNaira(totalKobo) : "-"}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted-foreground">Wallet balance</dt>
                <dd className="font-medium">{formatNaira(balanceKobo)}</dd>
              </div>
            </dl>
            {totalKobo != null && balanceKobo > 0 && totalKobo > balanceKobo && (
              <p className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
                Your balance is not enough for this batch. You are short {formatNaira(totalKobo - balanceKobo)}. Nothing will be created.
              </p>
            )}
          </div>

          {!showPin ? (
            <button type="button" disabled={!detailsValid} onClick={() => setShowPin(true)}
              className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
              Continue to PIN
            </button>
          ) : (
            <>
              <PinKeypad value={pin} onChange={setPin} disabled={creating} />
              {confirmPrice && (
                <button type="button" disabled={creating || pin.length < 4} onClick={() => submitCreate(confirmPrice.actualUnitPriceKobo)}
                  className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
                  {creating ? "Processing..." : `Confirm new price per code (${formatNaira(confirmPrice.actualUnitPriceKobo)})`}
                </button>
              )}
              <button type="button" disabled={creating || pin.length < 4 || !detailsValid} onClick={() => submitCreate(unitKobo ?? undefined)}
                className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
                {creating ? "Processing..." : totalKobo != null ? (kind === "shared" ? `Pay ${formatNaira(totalKobo)} and create shared code` : `Pay ${formatNaira(totalKobo)} and create ${quantity} codes`) : "Create"}
              </button>
              <p className="text-center text-xs text-muted-foreground">The total is deducted once, immediately. Codes are created only after the payment succeeds.</p>
            </>
          )}
        </div>
      )}
    </div>
  )
}
