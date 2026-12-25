// app/(admin)/admin/promo-codes/page.tsx
"use client"
// RETENTION FEATURE — admin management for checkout promo codes.
// Create a code as GENERAL (works on any service) or SPECIFIC to one
// service type, with a percentage or flat discount, optional min
// purchase, redemption caps and window. Customers type the code at
// checkout; see src/services/promoCodes.ts for the money rules.
import { useCallback, useEffect, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"

interface PromoCode {
  id: string
  code: string
  description: string | null
  discountType: "percentage" | "flat"
  discountValue: number
  maxDiscountKobo: number
  minPurchaseKobo: number
  serviceType: string | null
  startsAt: string | null
  expiresAt: string | null
  maxRedemptions: number
  maxRedemptionsPerUser: number
  timesUsed: number
  isEnabled: boolean
  createdAt: string
}

const SERVICE_TYPES = [
  "", "airtime", "data", "cable", "electricity", "exam_pin", "epin", "betting",
]

const emptyForm = {
  code: "",
  description: "",
  discountType: "percentage" as "percentage" | "flat",
  discountValue: "",
  maxDiscountKobo: "",
  minPurchaseKobo: "",
  serviceType: "",
  startsAt: "",
  expiresAt: "",
  maxRedemptions: "",
  maxRedemptionsPerUser: "1",
}

export default function PromoCodesAdminPage() {
  const [codes, setCodes] = useState<PromoCode[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [form, setForm] = useState(emptyForm)
  const [saving, setSaving] = useState(false)

  const getAuthHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.access_token) throw new Error("Your session has expired. Sign in again.")
    return { Authorization: `Bearer ${session.access_token}` }
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setError("")
    try {
      const headers = await getAuthHeader()
      const res = await fetch("/api/admin/promo-codes", { headers })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not load promo codes.")
      setCodes(Array.isArray(data.codes) ? data.codes : [])
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load promo codes.")
    } finally {
      setLoading(false)
    }
  }, [getAuthHeader])

  useEffect(() => {
    void load()
  }, [load])

  async function createCode(e: React.FormEvent) {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    setNotice("")
    setError("")
    try {
      const headers = { ...(await getAuthHeader()), "Content-Type": "application/json" }
      const body = {
        code: form.code.trim().toUpperCase(),
        description: form.description.trim() || null,
        discountType: form.discountType,
        discountValue: form.discountType === "percentage" ? Number(form.discountValue) : Math.round(Number(form.discountValue) * 100),
        maxDiscountKobo: form.maxDiscountKobo ? Math.round(Number(form.maxDiscountKobo) * 100) : 0,
        minPurchaseKobo: form.minPurchaseKobo ? Math.round(Number(form.minPurchaseKobo) * 100) : 0,
        serviceType: form.serviceType || null,
        startsAt: form.startsAt || null,
        expiresAt: form.expiresAt ? `${form.expiresAt} 23:59:59` : null,
        maxRedemptions: form.maxRedemptions ? Number(form.maxRedemptions) : 0,
        maxRedemptionsPerUser: form.maxRedemptionsPerUser ? Number(form.maxRedemptionsPerUser) : 1,
      }
      const res = await fetch("/api/admin/promo-codes", { method: "POST", headers, body: JSON.stringify(body) })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not create the promo code.")
      setNotice(`Promo code ${body.code} created.`)
      setForm(emptyForm)
      void load()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the promo code.")
    } finally {
      setSaving(false)
    }
  }

  async function toggle(code: PromoCode) {
    try {
      const headers = { ...(await getAuthHeader()), "Content-Type": "application/json" }
      const res = await fetch(`/api/admin/promo-codes/${code.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ isEnabled: !code.isEnabled }),
      })
      if (!res.ok) throw new Error("Update failed.")
      setCodes((current) => current.map((c) => (c.id === code.id ? { ...c, isEnabled: !c.isEnabled } : c)))
    } catch (err) {
      setError(err instanceof Error ? err.message : "Update failed.")
    }
  }

  async function remove(code: PromoCode) {
    if (!window.confirm(`Delete promo code ${code.code}? Existing redemptions are kept for reporting.`)) return
    try {
      const headers = await getAuthHeader()
      const res = await fetch(`/api/admin/promo-codes/${code.id}`, { method: "DELETE", headers })
      if (!res.ok) throw new Error("Delete failed.")
      setCodes((current) => current.filter((c) => c.id !== code.id))
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed.")
    }
  }

  function discountText(c: PromoCode) {
    if (c.discountType === "flat") return `${formatNaira(c.discountValue)} off`
    return `${c.discountValue}% off${c.maxDiscountKobo > 0 ? ` (max ${formatNaira(c.maxDiscountKobo)})` : ""}`
  }

  const input = "w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground"

  return (
    <main className="mx-auto max-w-5xl space-y-6 p-4 sm:p-6 lg:p-8">
      <div>
        <h1 className="text-2xl font-heading font-bold text-foreground">Promo Codes</h1>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">
          Checkout codes customers can type in for a discount. A code is either general (any service) or locked to one
          service. Discounts are applied server-side at purchase time — the checkout preview never moves money.
        </p>
      </div>

      {error && <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      {notice && <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">{notice}</p>}

      <section className="rounded-2xl border border-border bg-card p-4 shadow-sm sm:p-6">
        <h2 className="mb-1 font-heading font-semibold text-foreground">Create a code</h2>
        <p className="mb-4 text-sm text-muted-foreground">Percentage codes take 1–100. Flat codes are in naira. Leave the service blank for a general code.</p>
        <form onSubmit={createCode} className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="text-xs font-medium text-muted-foreground">Code *
            <input required value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })} placeholder="WELCOME10" maxLength={24} className={`mt-1 ${input}`} />
          </label>
          <label className="text-xs font-medium text-muted-foreground">Discount type *
            <select value={form.discountType} onChange={(e) => setForm({ ...form, discountType: e.target.value as "percentage" | "flat" })} className={`mt-1 ${input}`}>
              <option value="percentage">Percentage (%)</option>
              <option value="flat">Flat (₦)</option>
            </select>
          </label>
          <label className="text-xs font-medium text-muted-foreground">{form.discountType === "percentage" ? "Percent off (1-100) *" : "Flat discount (₦) *"}
            <input required type="number" min="1" value={form.discountValue} onChange={(e) => setForm({ ...form, discountValue: e.target.value })} className={`mt-1 ${input}`} />
          </label>
          <label className="text-xs font-medium text-muted-foreground">Max discount (₦, % codes only)
            <input type="number" min="0" value={form.maxDiscountKobo} onChange={(e) => setForm({ ...form, maxDiscountKobo: e.target.value })} placeholder="No cap" className={`mt-1 ${input}`} />
          </label>
          <label className="text-xs font-medium text-muted-foreground">Min purchase (₦)
            <input type="number" min="0" value={form.minPurchaseKobo} onChange={(e) => setForm({ ...form, minPurchaseKobo: e.target.value })} placeholder="No minimum" className={`mt-1 ${input}`} />
          </label>
          <label className="text-xs font-medium text-muted-foreground">Service
            <select value={form.serviceType} onChange={(e) => setForm({ ...form, serviceType: e.target.value })} className={`mt-1 ${input}`}>
              {SERVICE_TYPES.map((s) => <option key={s} value={s}>{s ? s.replaceAll("_", " ") : "General (all services)"}</option>)}
            </select>
          </label>
          <label className="text-xs font-medium text-muted-foreground">Starts (optional)
            <input type="date" value={form.startsAt} onChange={(e) => setForm({ ...form, startsAt: e.target.value })} className={`mt-1 ${input}`} />
          </label>
          <label className="text-xs font-medium text-muted-foreground">Expires (optional)
            <input type="date" value={form.expiresAt} onChange={(e) => setForm({ ...form, expiresAt: e.target.value })} className={`mt-1 ${input}`} />
          </label>
          <label className="text-xs font-medium text-muted-foreground">Max total redemptions
            <input type="number" min="0" value={form.maxRedemptions} onChange={(e) => setForm({ ...form, maxRedemptions: e.target.value })} placeholder="Unlimited" className={`mt-1 ${input}`} />
          </label>
          <label className="text-xs font-medium text-muted-foreground">Max per user
            <input type="number" min="0" value={form.maxRedemptionsPerUser} onChange={(e) => setForm({ ...form, maxRedemptionsPerUser: e.target.value })} className={`mt-1 ${input}`} />
          </label>
          <label className="text-xs font-medium text-muted-foreground sm:col-span-1 lg:col-span-2">Description (internal)
            <input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="e.g. Influencer collab - January campaign" className={`mt-1 ${input}`} />
          </label>
          <div className="flex items-end">
            <button type="submit" disabled={saving} className="min-h-10 w-full rounded-xl bg-primary px-4 text-sm font-semibold text-primary-foreground transition hover:opacity-90 disabled:opacity-50">
              {saving ? "Creating…" : "Create code"}
            </button>
          </div>
        </form>
      </section>

      <section className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center justify-between gap-3 border-b border-border p-4">
          <h2 className="font-heading font-semibold text-foreground">All codes ({codes.length})</h2>
          <button type="button" onClick={() => void load()} className="rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-secondary hover:border-primary/40 hover:text-primary">Refresh</button>
        </div>
        {loading ? (
          <div className="space-y-2 p-4">{[1, 2, 3].map((i) => <div key={i} className="h-14 animate-pulse rounded-lg bg-muted" />)}</div>
        ) : codes.length === 0 ? (
          <p className="p-6 text-center text-sm text-muted-foreground">No promo codes yet. Create your first one above.</p>
        ) : (
          <div className="divide-y divide-border">
            {codes.map((c) => (
              <div key={c.id} className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-foreground">
                    <span className="rounded-md bg-muted px-2 py-0.5 font-mono">{c.code}</span>
                    <span>{discountText(c)}</span>
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${c.isEnabled ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>
                      {c.isEnabled ? "Active" : "Disabled"}
                    </span>
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {c.serviceType ? `Only ${c.serviceType.replaceAll("_", " ")} · ` : "General · "}
                    {c.timesUsed} used{c.maxRedemptions > 0 ? ` / ${c.maxRedemptions}` : ""}
                    {c.minPurchaseKobo > 0 ? ` · min ${formatNaira(c.minPurchaseKobo)}` : ""}
                    {c.expiresAt ? ` · expires ${c.expiresAt.slice(0, 10)}` : ""}
                    {c.maxRedemptionsPerUser > 0 ? ` · ${c.maxRedemptionsPerUser}× per user` : ""}
                    {c.description ? ` · ${c.description}` : ""}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button type="button" onClick={() => void toggle(c)} className="rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-secondary hover:border-primary/40 hover:text-primary">
                    {c.isEnabled ? "Disable" : "Enable"}
                  </button>
                  <button type="button" onClick={() => void remove(c)} className="rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-destructive hover:bg-destructive/5">
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </main>
  )
}
