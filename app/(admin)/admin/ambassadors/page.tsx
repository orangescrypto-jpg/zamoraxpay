// app/(admin)/admin/ambassadors/page.tsx
// Ambassador Program control panel, four sections:
//   1. Applications queue: pending list -> full form answers ->
//      Approve / Reject (reason required on reject, shown to the
//      applicant, who can re-apply at any time).
//   2. Approved ambassadors: suspend/activate, can-withdraw toggle,
//      per-ambassador commission % and flat bonus overrides (blank =
//      platform default), lifetime earnings / withdrawn / pending.
//   3. Platform defaults: default commission %, flat bonus, commission
//      window (settings-editor pattern, same as /admin/pricing-policies).
//   4. Tier management: CRUD on ambassador_tiers plus the manual
//      "run monthly payouts" trigger (idempotent per ambassador+tier+month).
//
// Payout REQUESTS are not managed here on purpose: they flow through
// the existing /admin/withdrawals queue (tagged as ambassador payouts).

"use client"

import { useEffect, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira, formatDate } from "@/lib/utils"
import { ambassadorPromotionLabel } from "@/constants/ambassador"

interface ApplicationAnswers {
  fullName?: string
  phone?: string
  motivation?: string
  promotionMethods?: string[]
  promotionOther?: string | null
  primaryHandle?: string | null
  audienceRange?: string
  referredBefore?: boolean
  payoutBank?: { bankName?: string; accountNumber?: string; accountName?: string }
  socialHandles?: { instagram?: string | null; twitter?: string | null; tiktok?: string | null; facebook?: string | null }
}

interface PendingApplication {
  id: string
  userId: string
  fullName: string
  email: string
  phone: string
  application: ApplicationAnswers | null
  createdAt: string
}

interface AmbassadorRow {
  id: string
  userId: string
  fullName: string
  email: string
  phone: string
  status: "approved" | "suspended"
  canWithdraw: boolean
  commissionPctOverride: number | null
  flatBonusKoboOverride: number | null
  commissionPct: number
  flatBonusKobo: number
  lifetimeCommissionKobo: number
  tierBonusesKobo: number
  referralsThisMonth: number
  withdrawnKobo: number
  pendingPayoutsKobo: number
  updatedAt: string
}

interface TierRow {
  id: string
  label: string
  minReferrals: number
  bonusKobo: number
  isEnabled: boolean
}

const AUDIENCE_LABELS: Record<string, string> = {
  "<500": "Under 500",
  "500-2k": "500 to 2k",
  "2k-10k": "2k to 10k",
  "10k+": "10k+",
}

export default function AdminAmbassadorsPage() {
  const [pending, setPending] = useState<PendingApplication[]>([])
  const [ambassadors, setAmbassadors] = useState<AmbassadorRow[]>([])
  const [tiers, setTiers] = useState<TierRow[]>([])
  const [defaults, setDefaults] = useState({ commissionPct: "2.5", flatBonusNaira: "200", windowDays: "0" })
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null)

  // Per-row editable override drafts (naira for the flat bonus, % for commission)
  const [rateDrafts, setRateDrafts] = useState<Record<string, { commissionPct: string; flatBonusNaira: string }>>({})
  // Tier editor drafts (naira for bonus)
  const [tierDrafts, setTierDrafts] = useState<Record<string, { label: string; minReferrals: string; bonusNaira: string }>>({})
  const [newTier, setNewTier] = useState({ label: "", minReferrals: "", bonusNaira: "" })
  const [payoutPeriod, setPayoutPeriod] = useState(() => new Date().toISOString().slice(0, 7))
  const [payoutResult, setPayoutResult] = useState<string | null>(null)

  async function getAuthHeader() {
    const supabase = createClient()
    const {
      data: { session },
    } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  async function load() {
    setLoading(true)
    try {
      const res = await fetch("/api/admin/ambassadors", { headers: await getAuthHeader() })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? "Failed to load")
      setPending(data.pending ?? [])
      setAmbassadors(data.ambassadors ?? [])
      setTiers(data.tiers ?? [])
      if (data.defaults) {
        setDefaults({
          commissionPct: String(data.defaults.commissionPct ?? "2.5"),
          flatBonusNaira: String((data.defaults.flatBonusKobo ?? 0) / 100),
          windowDays: String(data.defaults.windowDays ?? 0),
        })
      }
      setRateDrafts(
        Object.fromEntries(
          (data.ambassadors ?? []).map((a: AmbassadorRow) => [
            a.id,
            {
              commissionPct: a.commissionPctOverride === null ? "" : String(a.commissionPctOverride),
              flatBonusNaira: a.flatBonusKoboOverride === null ? "" : String(a.flatBonusKoboOverride / 100),
            },
          ]),
        ),
      )
      setTierDrafts(
        Object.fromEntries(
          (data.tiers ?? []).map((t: TierRow) => [t.id, { label: t.label, minReferrals: String(t.minReferrals), bonusNaira: String(t.bonusKobo / 100) }]),
        ),
      )
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof Error ? err.message : "Failed to load" })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function nairaToKobo(naira: string): number {
    return Math.round(parseFloat(naira || "0") * 100)
  }

  async function post(url: string, body: Record<string, unknown>, busyKey: string, okText?: string) {
    setBusy(busyKey)
    setMessage(null)
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(await getAuthHeader()) },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? data.message ?? "Action failed")
      setMessage({ kind: "ok", text: okText ?? data.message ?? "Done" })
      await load()
      return data
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof Error ? err.message : "Action failed" })
      return null
    } finally {
      setBusy(null)
    }
  }

  async function patchTier(body: Record<string, unknown>, busyKey: string, okText?: string) {
    setBusy(busyKey)
    setMessage(null)
    try {
      const res = await fetch("/api/admin/ambassadors/tiers", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...(await getAuthHeader()) },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? data.message ?? "Update failed")
      setMessage({ kind: "ok", text: okText ?? data.message ?? "Done" })
      await load()
      return data
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof Error ? err.message : "Update failed" })
      return null
    } finally {
      setBusy(null)
    }
  }

  async function handleReview(app: PendingApplication, decision: "approved" | "rejected") {
    let reason: string | null = null
    if (decision === "rejected") {
      const input = prompt(`Reason for rejecting ${app.fullName}'s application (shown to the applicant):`)
      if (!input || !input.trim()) return
      reason = input.trim()
    } else {
      if (!confirm(`Approve ${app.fullName} as an ambassador?`)) return
    }
    await post("/api/admin/ambassadors", { ambassadorId: app.id, decision, reason }, `review:${app.id}`)
  }

  async function saveRates(a: AmbassadorRow) {
    const draft = rateDrafts[a.id] ?? { commissionPct: "", flatBonusNaira: "" }
    const pctRaw = draft.commissionPct.trim()
    const nairaRaw = draft.flatBonusNaira.trim()
    await post(
      "/api/admin/ambassadors/rates",
      {
        ambassadorId: a.id,
        commissionPctOverride: pctRaw === "" ? null : parseFloat(pctRaw),
        flatBonusKoboOverride: nairaRaw === "" ? null : nairaToKobo(nairaRaw),
      },
      `rates:${a.id}`,
      `Rates updated for ${a.fullName}.`,
    )
  }

  async function runPayouts() {
    setPayoutResult(null)
    const data = await post("/api/admin/ambassadors/tier-payouts", { period: payoutPeriod }, "payouts")
    if (data?.success) setPayoutResult(data.message)
  }

  return (
    <div className="p-6">
      <h1 className="text-2xl font-heading font-bold">Ambassadors</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Applications, rates, tiers and platform defaults. Payout requests live in the{" "}
        <a href="/admin/withdrawals" className="font-semibold text-primary hover:underline">
          Withdrawals queue
        </a>
        , tagged as ambassador payouts.
      </p>

      {message && (
        <div className={`mt-4 rounded-md p-3 text-sm ${message.kind === "error" ? "bg-red-50 text-red-800" : "bg-accent/10 text-accent"}`}>
          {message.text}
        </div>
      )}

      {loading ? (
        <p className="mt-6 text-muted-foreground">Loading...</p>
      ) : (
        <>
          {/* 1. Applications queue */}
          <section className="mt-6">
            <h2 className="text-lg font-semibold text-secondary">Applications ({pending.length} pending)</h2>
            {pending.length === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground">No pending applications.</p>
            ) : (
              <div className="mt-3 space-y-3">
                {pending.map((app) => {
                  const a = app.application ?? {}
                  const methods = (a.promotionMethods ?? []).map(ambassadorPromotionLabel).join(", ")
                  return (
                    <div key={app.id} className="rounded-lg border border-border bg-white p-4 dark:bg-card">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <p className="text-sm font-medium text-secondary">
                            {app.fullName} · {app.phone}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {app.email} · applied {formatDate(app.createdAt)}
                          </p>
                        </div>
                        <div className="flex gap-2">
                          <button
                            onClick={() => handleReview(app, "approved")}
                            disabled={busy !== null}
                            className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
                          >
                            {busy === `review:${app.id}` ? "Working..." : "Approve"}
                          </button>
                          <button
                            onClick={() => handleReview(app, "rejected")}
                            disabled={busy !== null}
                            className="rounded-md border border-destructive px-3 py-1.5 text-xs font-medium text-destructive disabled:opacity-50"
                          >
                            Reject
                          </button>
                        </div>
                      </div>

                      <div className="mt-3 grid grid-cols-1 gap-2 rounded-md bg-bg p-3 text-sm sm:grid-cols-2">
                        <p><strong>Motivation:</strong> {a.motivation ?? "-"}</p>
                        <p><strong>Promotion:</strong> {methods || "-"}{a.promotionOther ? ` (Other: ${a.promotionOther})` : ""}</p>
                        <p><strong>Platform/handle:</strong> {a.primaryHandle || "-"}</p>
                        <p><strong>Audience:</strong> {AUDIENCE_LABELS[a.audienceRange ?? ""] ?? a.audienceRange ?? "-"}</p>
                        <p><strong>Referred before:</strong> {a.referredBefore ? "Yes" : "No"}</p>
                        <p>
                          <strong>Payout account:</strong>{" "}
                          {a.payoutBank ? `${a.payoutBank.bankName ?? ""} · ${a.payoutBank.accountNumber ?? ""} · ${a.payoutBank.accountName ?? ""}` : "-"}
                        </p>
                        <p className="sm:col-span-2">
                          <strong>Socials:</strong>{" "}
                          {[
                            a.socialHandles?.instagram ? `IG: ${a.socialHandles.instagram}` : "",
                            a.socialHandles?.twitter ? `X: ${a.socialHandles.twitter}` : "",
                            a.socialHandles?.tiktok ? `TikTok: ${a.socialHandles.tiktok}` : "",
                            a.socialHandles?.facebook ? `FB: ${a.socialHandles.facebook}` : "",
                          ]
                            .filter(Boolean)
                            .join(", ") || "-"}
                        </p>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>

          {/* 2. Approved ambassadors */}
          <section className="mt-8">
            <h2 className="text-lg font-semibold text-secondary">Ambassadors ({ambassadors.length})</h2>
            {ambassadors.length === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground">No approved ambassadors yet.</p>
            ) : (
              <div className="mt-3 space-y-3">
                {ambassadors.map((a) => {
                  const draft = rateDrafts[a.id] ?? { commissionPct: "", flatBonusNaira: "" }
                  return (
                    <div key={a.id} className="rounded-lg border border-border bg-white p-4 dark:bg-card">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <p className="text-sm font-medium text-secondary">
                            {a.fullName} · {a.phone}
                            {a.status === "suspended" && (
                              <span className="ml-2 rounded bg-red-100 px-1.5 py-0.5 text-xs font-semibold text-red-700">Suspended</span>
                            )}
                          </p>
                          <p className="text-xs text-muted-foreground">{a.email}</p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            onClick={() => post("/api/admin/ambassadors/toggle", { ambassadorId: a.id, enabled: a.status === "suspended" }, `toggle:${a.id}`)}
                            disabled={busy !== null}
                            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-secondary disabled:opacity-50"
                          >
                            {a.status === "suspended" ? "Activate" : "Suspend"}
                          </button>
                          <button
                            onClick={() => post("/api/admin/ambassadors/rates", { ambassadorId: a.id, canWithdraw: !a.canWithdraw }, `withdraw:${a.id}`)}
                            disabled={busy !== null}
                            className={`rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${
                              a.canWithdraw ? "border border-accent text-accent" : "border border-destructive text-destructive"
                            }`}
                          >
                            {a.canWithdraw ? "Cash payouts: on" : "Cash payouts: off"}
                          </button>
                        </div>
                      </div>

                      <div className="mt-3 grid grid-cols-2 gap-2 rounded-md bg-bg p-3 text-sm sm:grid-cols-3">
                        <p><strong>Rate:</strong> {a.commissionPct}% + {formatNaira(a.flatBonusKobo)} flat</p>
                        <p><strong>Referrals this month:</strong> {a.referralsThisMonth}</p>
                        <p><strong>Lifetime commission:</strong> {formatNaira(a.lifetimeCommissionKobo)}</p>
                        <p><strong>Tier bonuses:</strong> {formatNaira(a.tierBonusesKobo)}</p>
                        <p><strong>Withdrawn:</strong> {formatNaira(a.withdrawnKobo)}</p>
                        <p><strong>Pending payouts:</strong> {formatNaira(a.pendingPayoutsKobo)}</p>
                      </div>

                      <div className="mt-3 flex flex-wrap items-end gap-3">
                        <div>
                          <label className="block text-xs text-muted-foreground">Commission % override (blank = default)</label>
                          <input
                            value={draft.commissionPct}
                            onChange={(e) => setRateDrafts((prev) => ({ ...prev, [a.id]: { ...draft, commissionPct: e.target.value } }))}
                            inputMode="decimal"
                            placeholder={String(a.commissionPct)}
                            className="mt-1 w-40 rounded-md border border-border px-2 py-1.5 text-sm"
                          />
                        </div>
                        <div>
                          <label className="block text-xs text-muted-foreground">Flat bonus override, ₦ (blank = default)</label>
                          <input
                            value={draft.flatBonusNaira}
                            onChange={(e) => setRateDrafts((prev) => ({ ...prev, [a.id]: { ...draft, flatBonusNaira: e.target.value } }))}
                            inputMode="decimal"
                            placeholder={String(a.flatBonusKobo / 100)}
                            className="mt-1 w-40 rounded-md border border-border px-2 py-1.5 text-sm"
                          />
                        </div>
                        <button
                          onClick={() => saveRates(a)}
                          disabled={busy !== null}
                          className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-secondary disabled:opacity-50"
                        >
                          {busy === `rates:${a.id}` ? "Saving..." : "Save rates"}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>

          {/* 3. Platform defaults */}
          <section className="mt-8">
            <h2 className="text-lg font-semibold text-secondary">Platform defaults</h2>
            <div className="mt-3 flex flex-wrap items-end gap-3 rounded-lg border border-border bg-white p-4 dark:bg-card">
              <div>
                <label className="block text-xs text-muted-foreground">Default commission %</label>
                <input
                  value={defaults.commissionPct}
                  onChange={(e) => setDefaults((prev) => ({ ...prev, commissionPct: e.target.value }))}
                  inputMode="decimal"
                  className="mt-1 w-40 rounded-md border border-border px-2 py-1.5 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-muted-foreground">Default flat bonus, ₦</label>
                <input
                  value={defaults.flatBonusNaira}
                  onChange={(e) => setDefaults((prev) => ({ ...prev, flatBonusNaira: e.target.value }))}
                  inputMode="decimal"
                  className="mt-1 w-40 rounded-md border border-border px-2 py-1.5 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-muted-foreground">Commission window, days (0 = forever)</label>
                <input
                  value={defaults.windowDays}
                  onChange={(e) => setDefaults((prev) => ({ ...prev, windowDays: e.target.value }))}
                  inputMode="numeric"
                  className="mt-1 w-40 rounded-md border border-border px-2 py-1.5 text-sm"
                />
              </div>
              <button
                onClick={() =>
                  post(
                    "/api/admin/ambassadors/settings",
                    {
                      commissionPct: parseFloat(defaults.commissionPct || "0"),
                      flatBonusKobo: nairaToKobo(defaults.flatBonusNaira),
                      windowDays: parseInt(defaults.windowDays || "0", 10),
                    },
                    "defaults",
                    "Ambassador defaults saved.",
                  )
                }
                disabled={busy !== null}
                className="rounded-md bg-primary px-4 py-2 text-xs font-medium text-primary-foreground disabled:opacity-50"
              >
                {busy === "defaults" ? "Saving..." : "Save defaults"}
              </button>
            </div>
          </section>

          {/* 4. Tier management */}
          <section className="mt-8">
            <h2 className="text-lg font-semibold text-secondary">Monthly tier bonuses</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              A tier pays out for a month when that many of an ambassador&apos;s referrals qualified (their referred
              users completed a first purchase) within that month. Every tier whose threshold is met pays; the same
              ambassador+tier+month can never pay twice.
            </p>

            {tiers.length === 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">No tiers configured yet. Add the first one below.</p>
            ) : (
              <div className="mt-3 space-y-2">
                {tiers.map((t) => {
                  const draft = tierDrafts[t.id] ?? { label: t.label, minReferrals: String(t.minReferrals), bonusNaira: String(t.bonusKobo / 100) }
                  return (
                    <div key={t.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-white p-3 dark:bg-card">
                      <input
                        value={draft.label}
                        onChange={(e) => setTierDrafts((prev) => ({ ...prev, [t.id]: { ...draft, label: e.target.value } }))}
                        className="w-32 rounded-md border border-border px-2 py-1.5 text-sm"
                        aria-label="Tier label"
                      />
                      <div className="flex items-center gap-1 text-xs text-muted-foreground">
                        min referrals
                        <input
                          value={draft.minReferrals}
                          onChange={(e) => setTierDrafts((prev) => ({ ...prev, [t.id]: { ...draft, minReferrals: e.target.value } }))}
                          inputMode="numeric"
                          className="w-16 rounded-md border border-border px-2 py-1.5 text-sm"
                          aria-label="Minimum referrals"
                        />
                      </div>
                      <div className="flex items-center gap-1 text-xs text-muted-foreground">
                        bonus ₦
                        <input
                          value={draft.bonusNaira}
                          onChange={(e) => setTierDrafts((prev) => ({ ...prev, [t.id]: { ...draft, bonusNaira: e.target.value } }))}
                          inputMode="decimal"
                          className="w-24 rounded-md border border-border px-2 py-1.5 text-sm"
                          aria-label="Bonus amount"
                        />
                      </div>
                      <label className="flex items-center gap-1 text-xs text-secondary">
                        <input
                          type="checkbox"
                          checked={t.isEnabled}
                          onChange={(e) => patchTier({ id: t.id, isEnabled: e.target.checked }, `tier:${t.id}`)}
                          className="h-4 w-4"
                        />
                        enabled
                      </label>
                      <button
                        onClick={() =>
                          patchTier(
                            { id: t.id, label: draft.label, minReferrals: parseInt(draft.minReferrals || "0", 10), bonusKobo: nairaToKobo(draft.bonusNaira) },
                            `tier:${t.id}`,
                            "Tier updated.",
                          )
                        }
                        disabled={busy !== null}
                        className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-secondary disabled:opacity-50"
                      >
                        Save
                      </button>
                      <button
                        onClick={async () => {
                          if (!confirm(`Delete tier "${t.label}"? Tiers with recorded payouts cannot be deleted.`)) return
                          setBusy(`tier:${t.id}`)
                          setMessage(null)
                          try {
                            const res = await fetch(`/api/admin/ambassadors/tiers?id=${encodeURIComponent(t.id)}`, {
                              method: "DELETE",
                              headers: await getAuthHeader(),
                            })
                            const data = await res.json().catch(() => ({}))
                            if (!res.ok) throw new Error(data.error ?? "Delete failed")
                            setMessage({ kind: "ok", text: "Tier deleted." })
                            await load()
                          } catch (err) {
                            setMessage({ kind: "error", text: err instanceof Error ? err.message : "Delete failed" })
                          } finally {
                            setBusy(null)
                          }
                        }}
                        disabled={busy !== null}
                        className="rounded-md border border-destructive px-3 py-1.5 text-xs font-medium text-destructive disabled:opacity-50"
                      >
                        Delete
                      </button>
                    </div>
                  )
                })}
              </div>
            )}

            <div className="mt-4 flex flex-wrap items-end gap-3 rounded-lg border border-dashed border-border p-4">
              <div>
                <label className="block text-xs text-muted-foreground">New tier label</label>
                <input
                  value={newTier.label}
                  onChange={(e) => setNewTier((prev) => ({ ...prev, label: e.target.value }))}
                  placeholder="Bronze"
                  className="mt-1 w-32 rounded-md border border-border px-2 py-1.5 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-muted-foreground">Min referrals/month</label>
                <input
                  value={newTier.minReferrals}
                  onChange={(e) => setNewTier((prev) => ({ ...prev, minReferrals: e.target.value }))}
                  inputMode="numeric"
                  className="mt-1 w-24 rounded-md border border-border px-2 py-1.5 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-muted-foreground">Bonus ₦</label>
                <input
                  value={newTier.bonusNaira}
                  onChange={(e) => setNewTier((prev) => ({ ...prev, bonusNaira: e.target.value }))}
                  inputMode="decimal"
                  className="mt-1 w-24 rounded-md border border-border px-2 py-1.5 text-sm"
                />
              </div>
              <button
                onClick={() =>
                  post(
                    "/api/admin/ambassadors/tiers",
                    { label: newTier.label, minReferrals: parseInt(newTier.minReferrals || "0", 10), bonusKobo: nairaToKobo(newTier.bonusNaira) },
                    "newTier",
                    "Tier created.",
                  ).then((data) => {
                    if (data?.success) setNewTier({ label: "", minReferrals: "", bonusNaira: "" })
                  })
                }
                disabled={busy !== null || !newTier.label.trim()}
                className="rounded-md bg-primary px-4 py-2 text-xs font-medium text-primary-foreground disabled:opacity-50"
              >
                {busy === "newTier" ? "Adding..." : "Add tier"}
              </button>
            </div>

            <div className="mt-6 rounded-lg border border-border bg-white p-4 dark:bg-card">
              <h3 className="text-sm font-semibold text-secondary">Run monthly payouts</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                Pays every enabled tier whose threshold was met in the chosen month. Safe to re-run: already-paid
                ambassador+tier+month combinations are skipped. Current or last two months only.
              </p>
              <div className="mt-3 flex flex-wrap items-end gap-3">
                <div>
                  <label className="block text-xs text-muted-foreground">Month</label>
                  <input
                    type="month"
                    value={payoutPeriod}
                    onChange={(e) => setPayoutPeriod(e.target.value)}
                    className="mt-1 rounded-md border border-border px-2 py-1.5 text-sm"
                  />
                </div>
                <button
                  onClick={runPayouts}
                  disabled={busy !== null || !payoutPeriod}
                  className="rounded-md bg-primary px-4 py-2 text-xs font-medium text-primary-foreground disabled:opacity-50"
                >
                  {busy === "payouts" ? "Running..." : "Run payouts"}
                </button>
              </div>
              {payoutResult && <p className="mt-2 text-sm text-accent">{payoutResult}</p>}
            </div>
          </section>
        </>
      )}
    </div>
  )
}
