// app/(admin)/admin/pricing-policies/page.tsx
// app/(admin)/admin/pricing-policies/page.tsx
"use client"

import { useEffect, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"

type FeeType = "flat" | "percentage"
type PricingBasisStrategy = "cheapest" | "default" | "highest"

interface PricingPolicy {
  serviceType: string
  retailFeeType: FeeType
  retailFeeValue: number
  wholesaleFeeType: FeeType
  wholesaleFeeValue: number
  convenienceFeeType: FeeType
  convenienceFeeValue: number
  pricingBasisStrategy: PricingBasisStrategy
  updatedBy: string | null
  updatedAt: string
}

interface EditableRow {
  serviceType: string
  retailFeeType: FeeType
  retailFeeNaira: string // percentage stored as e.g. "5" meaning 5%; flat stored as naira
  wholesaleFeeType: FeeType
  wholesaleFeeNaira: string
  convenienceFeeType: FeeType
  convenienceFeeNaira: string
  pricingBasisStrategy: PricingBasisStrategy
}

const BASIS_STRATEGY_LABELS: Record<PricingBasisStrategy, string> = {
  cheapest: "Cheapest provider",
  default: "Default (one below highest - recommended)",
  highest: "Highest provider",
}

const SERVICE_LABELS: Record<string, string> = {
  data: "Data",
  cable: "Cable TV",
  electricity: "Electricity",
  airtime: "Airtime",
  exam_pin: "Exam Pin",
  epin: "ePIN",
  betting: "Betting",
}

// Basis points <-> percent for display. 500 basis points = 5%.
function basisPointsToPercent(bp: number): string {
  return (bp / 100).toString()
}
function percentToBasisPoints(percent: string): number {
  return Math.round(parseFloat(percent || "0") * 100)
}
function koboToNaira(kobo: number): string {
  return (kobo / 100).toString()
}
function nairaToKobo(naira: string): number {
  return Math.round(parseFloat(naira || "0") * 100)
}

function policyToEditableRow(p: PricingPolicy): EditableRow {
  return {
    serviceType: p.serviceType,
    retailFeeType: p.retailFeeType,
    retailFeeNaira:
      p.retailFeeType === "percentage" ? basisPointsToPercent(p.retailFeeValue) : koboToNaira(p.retailFeeValue),
    wholesaleFeeType: p.wholesaleFeeType,
    wholesaleFeeNaira:
      p.wholesaleFeeType === "percentage"
        ? basisPointsToPercent(p.wholesaleFeeValue)
        : koboToNaira(p.wholesaleFeeValue),
    convenienceFeeType: p.convenienceFeeType,
    convenienceFeeNaira:
      p.convenienceFeeType === "percentage"
        ? basisPointsToPercent(p.convenienceFeeValue)
        : koboToNaira(p.convenienceFeeValue),
    pricingBasisStrategy: p.pricingBasisStrategy ?? "default",
  }
}

export default function PricingPoliciesPage() {
  const [rows, setRows] = useState<EditableRow[]>([])
  const [loading, setLoading] = useState(true)
  const [savingType, setSavingType] = useState<string | null>(null)
  const [results, setResults] = useState<Record<string, { success?: boolean; error?: string; reconciled?: any }>>({})

  async function getAuthHeader() {
    const supabase = createClient()
    const {
      data: { session },
    } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  async function load() {
    setLoading(true)
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/pricing-policies", { headers })
    const data = await res.json()
    const policies: PricingPolicy[] = data.policies ?? []
    setRows(policies.map(policyToEditableRow))
    setLoading(false)
  }

  useEffect(() => {
    load()
  }, [])

  function updateRow(serviceType: string, patch: Partial<EditableRow>) {
    setRows((prev) => prev.map((r) => (r.serviceType === serviceType ? { ...r, ...patch } : r)))
  }

  async function savePolicy(row: EditableRow) {
    setSavingType(row.serviceType)
    setResults((prev) => ({ ...prev, [row.serviceType]: {} }))
    try {
      const headers = await getAuthHeader()
      const res = await fetch("/api/admin/pricing-policies", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType: row.serviceType,
          retailFeeType: row.retailFeeType,
          retailFeeValue:
            row.retailFeeType === "percentage"
              ? percentToBasisPoints(row.retailFeeNaira)
              : nairaToKobo(row.retailFeeNaira),
          wholesaleFeeType: row.wholesaleFeeType,
          wholesaleFeeValue:
            row.wholesaleFeeType === "percentage"
              ? percentToBasisPoints(row.wholesaleFeeNaira)
              : nairaToKobo(row.wholesaleFeeNaira),
          convenienceFeeType: row.convenienceFeeType,
          convenienceFeeValue:
            row.convenienceFeeType === "percentage"
              ? percentToBasisPoints(row.convenienceFeeNaira)
              : nairaToKobo(row.convenienceFeeNaira),
          pricingBasisStrategy: row.pricingBasisStrategy,
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        setResults((prev) => ({ ...prev, [row.serviceType]: { error: data.error ?? "Save failed" } }))
      } else {
        setResults((prev) => ({ ...prev, [row.serviceType]: { success: true, reconciled: data.reconciled } }))
      }
    } catch (err) {
      setResults((prev) => ({
        ...prev,
        [row.serviceType]: { error: err instanceof Error ? err.message : "Save failed" },
      }))
    } finally {
      setSavingType(null)
    }
  }

  if (loading) return <div className="p-6">Loading...</div>

  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6">
      <div>
        <h1 className="font-heading text-xl font-semibold text-secondary-text">Pricing Policies</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Set one general retail, wholesale, and convenience fee per service. This applies automatically to every
          plan under that service - except plans you've priced individually by hand, which stay untouched. Saving
          here reprices every auto-priced plan under that service immediately.
        </p>
      </div>

      {rows.map((row) => {
        const result = results[row.serviceType]
        return (
          <div key={row.serviceType} className="rounded-lg border border-border bg-white p-4">
            <h2 className="mb-3 font-heading font-semibold text-secondary-text">
              {SERVICE_LABELS[row.serviceType] ?? row.serviceType}
            </h2>

            <div className="grid gap-4 sm:grid-cols-3">
              <FeeInput
                label="Retail fee"
                feeType={row.retailFeeType}
                value={row.retailFeeNaira}
                onTypeChange={(t) => updateRow(row.serviceType, { retailFeeType: t })}
                onValueChange={(v) => updateRow(row.serviceType, { retailFeeNaira: v })}
              />
              <FeeInput
                label="Wholesale fee"
                feeType={row.wholesaleFeeType}
                value={row.wholesaleFeeNaira}
                onTypeChange={(t) => updateRow(row.serviceType, { wholesaleFeeType: t })}
                onValueChange={(v) => updateRow(row.serviceType, { wholesaleFeeNaira: v })}
              />
              <FeeInput
                label="Convenience fee"
                feeType={row.convenienceFeeType}
                value={row.convenienceFeeNaira}
                onTypeChange={(t) => updateRow(row.serviceType, { convenienceFeeType: t })}
                onValueChange={(v) => updateRow(row.serviceType, { convenienceFeeNaira: v })}
              />
            </div>

            <div className="mt-4">
              <label className="mb-1 block text-xs font-medium text-muted-foreground">
                Price shown to customer is based on
              </label>
              <select
                value={row.pricingBasisStrategy}
                onChange={(e) =>
                  updateRow(row.serviceType, { pricingBasisStrategy: e.target.value as PricingBasisStrategy })
                }
                className="w-full rounded-md border border-border px-3 py-2 text-sm sm:w-auto"
              >
                {(Object.keys(BASIS_STRATEGY_LABELS) as PricingBasisStrategy[]).map((strategy) => (
                  <option key={strategy} value={strategy}>
                    {BASIS_STRATEGY_LABELS[strategy]}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-muted-foreground">
                Controls only what the customer is charged. The order router always tries the cheapest live
                provider first regardless of this setting.
              </p>
            </div>

            <button
              onClick={() => savePolicy(row)}
              disabled={savingType === row.serviceType}
              className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {savingType === row.serviceType ? "Saving..." : "Save & apply to all plans"}
            </button>

            {result?.error && <p className="mt-3 text-sm text-destructive">{result.error}</p>}
            {result?.success && (
              <p className="mt-3 text-sm font-medium text-secondary-text">
                Applied. {result.reconciled?.scanned ?? 0} plans scanned -{" "}
                {result.reconciled?.created ?? 0} created, {result.reconciled?.updated ?? 0} repriced,{" "}
                {result.reconciled?.skippedManual ?? 0} left untouched (manually priced).
              </p>
            )}
          </div>
        )
      })}

      <OtherServicesPricing getAuthHeader={getAuthHeader} />
    </div>
  )
}

type OtherFieldKind = "naira" | "percent" | "count"

interface OtherField {
  key: string
  label: string
  kind: OtherFieldKind
  hint: string
}

interface OtherService {
  title: string
  description: string
  fields: OtherField[]
}

const OTHER_SERVICES: OtherService[] = [
  {
    title: "Bulk SMS",
    description:
      "Sold per SMS unit. There is no plan list for this service, so the price is one flat amount per unit.",
    fields: [
      {
        key: "bulk_sms_price_per_unit_kobo",
        label: "Price per SMS unit",
        kind: "naira",
        hint: "What the customer pays for one unit. Total = units x recipients x this price.",
      },
      {
        key: "bulk_sms_max_recipients",
        label: "Max recipients per send",
        kind: "count",
        hint: "Upper limit of numbers in one send.",
      },
    ],
  },
  {
    title: "eSIM",
    description:
      "Customers are charged the provider's live price at the moment of purchase, plus this markup. The cached catalog price is never charged.",
    fields: [
      {
        key: "esim_markup_pct",
        label: "Markup on provider price",
        kind: "percent",
        hint: "Percentage added on top of the provider price. 5 means 5%.",
      },
    ],
  },
  {
    title: "Airtime to Cash",
    description:
      "Customers are paid into their wallet as a share of the airtime value they convert. A lower rate means a bigger margin for you.",
    fields: [
      {
        key: "airtime_to_cash_discount_percent",
        label: "Wallet payout rate",
        kind: "percent",
        hint: "Percentage of the airtime value credited to the customer. 80 means a customer converting N1,000 gets N800.",
      },
    ],
  },
]

function storedToInput(kind: OtherFieldKind, stored: string | undefined): string {
  if (stored === undefined || stored === "") return ""
  const n = parseFloat(stored)
  if (!Number.isFinite(n)) return ""
  return kind === "naira" ? String(n / 100) : String(n)
}

function inputToStored(kind: OtherFieldKind, input: string): string {
  const n = parseFloat(input)
  if (kind === "naira") return String(Math.round(n * 100))
  return String(n)
}

function OtherServicesPricing({ getAuthHeader }: { getAuthHeader: () => Promise<{ Authorization: string }> }) {
  const [values, setValues] = useState<Record<string, string>>({})
  const [loaded, setLoaded] = useState(false)
  const [savingTitle, setSavingTitle] = useState<string | null>(null)
  const [messages, setMessages] = useState<Record<string, { ok: boolean; text: string }>>({})

  useEffect(() => {
    let cancelled = false
    async function loadSettings() {
      try {
        const headers = await getAuthHeader()
        const res = await fetch("/api/admin/settings", { headers })
        const data = await res.json()
        const stored: Record<string, string> = {}
        for (const item of data.settings ?? []) stored[item.key] = item.value
        const next: Record<string, string> = {}
        for (const svc of OTHER_SERVICES) {
          for (const f of svc.fields) next[f.key] = storedToInput(f.kind, stored[f.key])
        }
        if (!cancelled) setValues(next)
      } finally {
        if (!cancelled) setLoaded(true)
      }
    }
    loadSettings()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function saveService(svc: OtherService) {
    for (const f of svc.fields) {
      const n = parseFloat(values[f.key] ?? "")
      if (!Number.isFinite(n) || n < 0) {
        setMessages((prev) => ({ ...prev, [svc.title]: { ok: false, text: `Enter a valid number for "${f.label}".` } }))
        return
      }
    }
    setSavingTitle(svc.title)
    setMessages((prev) => ({ ...prev, [svc.title]: { ok: true, text: "" } }))
    try {
      const headers = await getAuthHeader()
      for (const f of svc.fields) {
        const res = await fetch("/api/admin/settings", {
          method: "PATCH",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ key: f.key, value: inputToStored(f.kind, values[f.key]) }),
        })
        if (!res.ok) {
          const data = await res.json().catch(() => ({}))
          setMessages((prev) => ({
            ...prev,
            [svc.title]: { ok: false, text: data.error ?? `Could not save "${f.label}".` },
          }))
          return
        }
      }
      setMessages((prev) => ({ ...prev, [svc.title]: { ok: true, text: "Saved. The new price applies to the next purchase." } }))
    } catch (err) {
      setMessages((prev) => ({
        ...prev,
        [svc.title]: { ok: false, text: err instanceof Error ? err.message : "Save failed" },
      }))
    } finally {
      setSavingTitle(null)
    }
  }

  return (
    <div className="space-y-4 pt-2">
      <div>
        <h2 className="font-heading text-lg font-semibold text-secondary-text">Other services</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          These services have no plan list, so they use one simple price setting each instead of retail,
          wholesale and convenience fees.
        </p>
      </div>

      {!loaded && <p className="text-sm text-muted-foreground">Loading...</p>}

      {loaded &&
        OTHER_SERVICES.map((svc) => {
          const msg = messages[svc.title]
          return (
            <div key={svc.title} className="rounded-lg border border-border bg-white p-4">
              <h3 className="font-heading font-semibold text-secondary-text">{svc.title}</h3>
              <p className="mt-1 text-xs text-muted-foreground">{svc.description}</p>

              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                {svc.fields.map((f) => (
                  <div key={f.key}>
                    <label className="mb-1 block text-xs font-medium text-muted-foreground">{f.label}</label>
                    <div className="flex items-center gap-2">
                      {f.kind === "naira" && <span className="text-sm text-muted-foreground">₦</span>}
                      <input
                        type="number"
                        min="0"
                        step={f.kind === "count" ? "1" : "0.01"}
                        value={values[f.key] ?? ""}
                        onChange={(e) => setValues((prev) => ({ ...prev, [f.key]: e.target.value }))}
                        className="w-full rounded-md border border-border px-3 py-2 text-sm"
                      />
                      {f.kind === "percent" && <span className="text-sm text-muted-foreground">%</span>}
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{f.hint}</p>
                  </div>
                ))}
              </div>

              <button
                onClick={() => saveService(svc)}
                disabled={savingTitle === svc.title}
                className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
              >
                {savingTitle === svc.title ? "Saving..." : "Save price"}
              </button>

              {msg?.text && (
                <p className={`mt-3 text-sm ${msg.ok ? "font-medium text-secondary-text" : "text-destructive"}`}>{msg.text}</p>
              )}
            </div>
          )
        })}
    </div>
  )
}

function FeeInput({
  label,
  feeType,
  value,
  onTypeChange,
  onValueChange,
}: {
  label: string
  feeType: FeeType
  value: string
  onTypeChange: (t: FeeType) => void
  onValueChange: (v: string) => void
}) {
  return (
    <div>
      <label className="mb-1 block text-xs font-medium text-muted-foreground">{label}</label>
      <div className="flex gap-2">
        <select
          value={feeType}
          onChange={(e) => onTypeChange(e.target.value as FeeType)}
          className="rounded-md border border-border px-2 py-2 text-sm"
        >
          <option value="flat">₦ flat</option>
          <option value="percentage">%</option>
        </select>
        <input
          type="number"
          min="0"
          step="0.01"
          value={value}
          onChange={(e) => onValueChange(e.target.value)}
          className="w-full rounded-md border border-border px-3 py-2 text-sm"
          placeholder={feeType === "percentage" ? "e.g. 5" : "e.g. 10"}
        />
      </div>
    </div>
  )
}
