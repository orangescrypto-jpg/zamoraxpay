
// app/(admin)/admin/settings/page.tsx
"use client"

import { useEffect, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import type { SiteSetting } from "@/src/services/siteSettings"

const GROUPS: { title: string; keys: string[] }[] = [
  { title: "Homepage & Blog", keys: ["homepage_post_count", "related_post_count"] },
  {
    title: "Google AdSense",
    keys: ["adsense_enabled", "adsense_client_id", "adsense_homepage_footer_slot", "adsense_blog_post_slot"],
  },
  { title: "Reseller", keys: ["reseller_upgrade_fee_kobo"] },
  {
    title: "Withdrawal",
    keys: [
      "withdrawal_min_amount_kobo",
      "withdrawal_fee_kobo",
      "withdrawal_payout_method",
      "refund_withdrawal_monthly_limit",
    ],
  },
  {
    title: "A2C Withdrawal",
    keys: ["a2c_withdrawal_min_amount_kobo", "a2c_withdrawal_fee_kobo"],
  },
  {
    title: "Rewards Withdrawal",
    keys: ["rewards_withdrawal_min_amount_kobo", "rewards_withdrawal_fee_kobo"],
  },
  {
    title: "Cashback",
    keys: [
      "cashback_enabled",
      "cashback_min_amount_kobo",
      "cashback_type",
      "cashback_percentage",
      "cashback_flat_amount_kobo",
      "cashback_max_amount_kobo",
    ],
  },
  { title: "Turnstile CAPTCHA (Signup)", keys: ["turnstile_site_key"] },
  { title: "WhatsApp Support", keys: ["whatsapp_support_enabled", "whatsapp_support_number"] },
  { title: "Support", keys: ["support_url", "support_email"] },
  { title: "Signup Bonus", keys: ["signup_bonus_amount_kobo"] },
  { title: "Referral Bonus", keys: ["referral_bonus_amount_kobo"] },
  { title: "Ambassador Bonus", keys: ["ambassador_flat_bonus_kobo"] },
  {
    title: "Deposit Bonus",
    keys: [
      "deposit_bonus_enabled",
      "deposit_bonus_min_amount_kobo",
      "deposit_bonus_type",
      "deposit_bonus_percentage",
      "deposit_bonus_flat_amount_kobo",
      "deposit_bonus_max_amount_kobo",
    ],
  },
  { title: "Weekend Bonus", keys: ["weekend_bonus_amount_kobo", "weekend_bonus_days"] },
  {
    title: "Korapay Charges",
    keys: [
      "korapay_charge_enabled",
      "korapay_charge_type",
      "korapay_charge_percentage",
      "korapay_charge_flat_amount_kobo",
      "korapay_charge_max_amount_kobo",
    ],
  },
  {
    title: "Airtime to Cash",
    keys: ["airtime_to_cash_discount_percent", "airtime_to_cash_contact_phone", "airtime_to_cash_contact_email"],
  },
  { title: "Bulk SMS", keys: ["bulk_sms_price_per_unit_kobo", "bulk_sms_max_recipients"] },
  { title: "eSIM", keys: ["esim_markup_pct"] },
  {
    title: "Provider Low Balance Alerts",
    keys: [
      "clubkonnect_low_balance_threshold_kobo",
      "mysubwallet_low_balance_threshold_kobo",
      "inlomax_low_balance_threshold_kobo",
      "pairgate_low_balance_threshold_kobo",
    ],
  },
  {
    title: "Daily Streak",
    keys: ["daily_streak_enabled", "daily_streak_grace_days_per_week"],
  },
  {
    title: "Gift Services",
    keys: [
      "gift_airtime_min_kobo",
      "gift_airtime_max_kobo",
      "gift_expiry_days",
      "gift_daily_create_limit_retail",
      "gift_daily_create_limit_reseller",
      "gift_new_account_daily_redeem_limit",
      "gift_bulk_max_quantity_retail",
      "gift_bulk_max_quantity_reseller",
      "gift_shared_max_recipients_retail",
      "gift_shared_max_recipients_reseller",
    ],
  },
  {
    title: "Wallet Transfers",
    keys: [
      "transfer_min_amount_kobo",
      "transfer_max_amount_kobo",
      "transfer_daily_limit_kobo",
      "transfer_fee_kobo",
      "transfer_new_account_cooldown_hours",
    ],
  },
]

interface StreakTier {
  id: string
  dayFrom: number
  dayTo: number | null
  baseAmountKobo: number
  stepAmountKobo: number
}

export default function AdminSettingsPage() {
  const [settings, setSettings] = useState<Record<string, SiteSetting>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState<string | null>(null)
  // Per-field save feedback, same idea as the feature-flags page -
  // "saved" clears itself after 2s, "error" stays so a failed save is
  // never mistaken for a successful one.
  const [status, setStatus] = useState<Record<string, "saved" | "error">>({})

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  async function load() {
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/settings", { headers })
    const data = await res.json()
    const map: Record<string, SiteSetting> = {}
    for (const s of data.settings ?? []) map[s.key] = s
    setSettings(map)
    setLoading(false)
  }

  useEffect(() => {
    load()
  }, [])

  async function save(key: string, value: string) {
    setSaving(key)
    setStatus((prev) => {
      const { [key]: _, ...rest } = prev
      return rest
    })
    const headers = await getAuthHeader()
    try {
      const res = await fetch("/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ key, value }),
      })
      if (!res.ok) throw new Error("Save failed")

      setSettings((prev) => ({ ...prev, [key]: { ...prev[key], value } }))
      setStatus((prev) => ({ ...prev, [key]: "saved" }))
      setTimeout(() => {
        setStatus((prev) => {
          const { [key]: _, ...rest } = prev
          return rest
        })
      }, 2000)
    } catch {
      setStatus((prev) => ({ ...prev, [key]: "error" }))
    } finally {
      setSaving(null)
    }
  }

  if (loading) return <div className="p-6 text-muted-foreground">Loading...</div>

  return (
    <div className="mx-auto max-w-2xl space-y-8 p-6">
      <h1 className="text-2xl font-heading font-bold">Site Settings</h1>

      {GROUPS.map((group) => (
        <div key={group.title}>
          <h2 className="mb-3 font-heading font-semibold text-secondary-text">{group.title}</h2>
          <div className="space-y-3">
            {group.keys.map((key) => {
              const setting = settings[key]
              if (!setting) return null
              return (
                <SettingField
                  key={key}
                  setting={setting}
                  onSave={save}
                  saving={saving === key}
                  status={status[key]}
                />
              )
            })}
          </div>
        </div>
      ))}

      <StreakTiersSection />
      <TurnstileSecretKeySection />
      <CronSecretSection />
    </div>
  )
}

function TurnstileSecretKeySection() {
  const [value, setValue] = useState("")
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<"idle" | "success" | "error">("idle")
  const [error, setError] = useState<string | null>(null)

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  async function save() {
    setSaving(true)
    setStatus("idle")
    setError(null)
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/turnstile-secret-key", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ value }),
    })
    const data = await res.json()
    setSaving(false)
    if (!res.ok) {
      setStatus("error")
      setError(data.error ?? "Save failed")
      return
    }
    setStatus("success")
    setValue("")
  }

  return (
    <div>
      <h2 className="mb-3 font-heading font-semibold text-secondary-text">Turnstile Secret Key</h2>
      <div className="rounded-lg border border-border bg-white p-4 space-y-3">
        <p className="text-xs text-muted-foreground">
          Cloudflare Turnstile secret key, used server-side to verify the signup CAPTCHA token.
          Write-only - the current value is never shown here. Get this from the Cloudflare dashboard
          under Turnstile - your widget - Widget Keys. If left unset, the app falls back to the
          TURNSTILE_SECRET_KEY environment variable.
        </p>
        <input
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="0x4AAAAAAG..."
          autoComplete="off"
          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground"
        />
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={save}
            disabled={saving || value.length < 10}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {saving ? "Saving..." : "Save"}
          </button>
          {status === "success" && <span className="text-xs text-green-600">Saved.</span>}
          {status === "error" && <span className="text-xs text-destructive">{error}</span>}
        </div>
      </div>
    </div>
  )
}

function CronSecretSection() {
  const [value, setValue] = useState("")
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<"idle" | "success" | "error">("idle")
  const [error, setError] = useState<string | null>(null)

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  function generate() {
    const bytes = new Uint8Array(32)
    crypto.getRandomValues(bytes)
    setValue(Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""))
    setStatus("idle")
  }

  async function save() {
    setSaving(true)
    setStatus("idle")
    setError(null)
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/cron-secret", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ value }),
    })
    const data = await res.json()
    setSaving(false)
    if (!res.ok) {
      setStatus("error")
      setError(data.error ?? "Save failed")
      return
    }
    setStatus("success")
    setValue("")
  }

  return (
    <div>
      <h2 className="mb-3 font-heading font-semibold text-secondary-text">Cron Secret</h2>
      <div className="rounded-lg border border-border bg-white p-4 space-y-3">
        <p className="text-xs text-muted-foreground">
          Bearer token required by scheduled job endpoints (auto-reload, reconcile-pending-orders,
          weekend-bonus). Write-only - the current value is never shown here. Rotating it invalidates
          the old value immediately, so update your cron provider's header at the same time.
        </p>
        <div className="flex gap-2">
          <input
            type="text"
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              setStatus("idle")
            }}
            placeholder="Paste or generate a new secret"
            className="flex-1 rounded-md border border-border px-3 py-1.5 text-sm font-mono"
          />
          <button
            onClick={generate}
            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-secondary-text"
          >
            Generate
          </button>
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
        {status === "success" && (
          <p className="text-xs text-green-600">
            Saved. Update the Authorization header in cron-job.org for every job now.
          </p>
        )}
        <div className="flex justify-end">
          <button
            onClick={save}
            disabled={saving || value.length < 24}
            className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
          >
            {saving ? "Saving..." : "Save New Secret"}
          </button>
        </div>
      </div>
    </div>
  )
}

function StreakTiersSection() {
  const [tiers, setTiers] = useState<StreakTier[]>([])
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState<StreakTier | "new" | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  async function load() {
    setLoading(true)
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/daily-streak/tiers", { headers })
    const data = await res.json()
    setTiers(data.tiers ?? [])
    setLoading(false)
  }

  useEffect(() => {
    load()
  }, [])

  async function handleSave(tier: StreakTier | Omit<StreakTier, "id">) {
    setSaving(true)
    setError(null)
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/daily-streak/tiers", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(tier),
    })
    const data = await res.json()
    setSaving(false)
    if (!res.ok) {
      setError(data.error ?? "Save failed")
      return
    }
    setTiers(data.tiers ?? [])
    setEditing(null)
  }

  async function handleDelete(id: string) {
    if (!confirm("Delete this tier? This cannot be undone.")) return
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/daily-streak/tiers", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ id }),
    })
    const data = await res.json()
    if (res.ok) setTiers(data.tiers ?? [])
  }

  return (
    <div>
      <div className="mb-3 flex items-center justify-between">
        <h2 className="font-heading font-semibold text-secondary-text">Daily Streak: Reward Tiers</h2>
        {editing === null && (
          <button
            onClick={() => setEditing("new")}
            className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground"
          >
            + Add Tier
          </button>
        )}
      </div>

      {loading ? (
        <div className="text-sm text-muted-foreground">Loading tiers...</div>
      ) : (
        <div className="space-y-3">
          {tiers.map((tier) =>
            editing !== "new" && editing?.id === tier.id ? (
              <TierForm
                key={tier.id}
                tier={tier}
                saving={saving}
                error={error}
                onCancel={() => {
                  setEditing(null)
                  setError(null)
                }}
                onSave={handleSave}
              />
            ) : (
              <div key={tier.id} className="rounded-lg border border-border bg-white p-4">
                <div className="flex items-center justify-between">
                  <div className="text-sm text-secondary-text">
                    <span className="font-medium">
                      Day {tier.dayFrom}
                      {tier.dayTo === null ? "+" : ` to ${tier.dayTo}`}
                    </span>
                    <span className="ml-2 text-muted-foreground">
                      ₦{(tier.baseAmountKobo / 100).toFixed(2)} base
                      {tier.stepAmountKobo > 0 && `, +₦${(tier.stepAmountKobo / 100).toFixed(2)}/day`}
                    </span>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={() => setEditing(tier)}
                      className="rounded-md border border-border px-3 py-1 text-xs font-medium text-secondary-text"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => handleDelete(tier.id)}
                      className="rounded-md border border-destructive px-3 py-1 text-xs font-medium text-destructive"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              </div>
            ),
          )}

          {editing === "new" && (
            <TierForm
              saving={saving}
              error={error}
              onCancel={() => {
                setEditing(null)
                setError(null)
              }}
              onSave={handleSave}
            />
          )}

          {tiers.length === 0 && editing !== "new" && (
            <p className="text-sm text-muted-foreground">No tiers configured yet.</p>
          )}
        </div>
      )}
    </div>
  )
}

function TierForm({
  tier,
  saving,
  error,
  onCancel,
  onSave,
}: {
  tier?: StreakTier
  saving: boolean
  error: string | null
  onCancel: () => void
  onSave: (tier: StreakTier | Omit<StreakTier, "id">) => void
}) {
  const [dayFrom, setDayFrom] = useState(String(tier?.dayFrom ?? ""))
  const [dayTo, setDayTo] = useState(tier?.dayTo === null || tier?.dayTo === undefined ? "" : String(tier.dayTo))
  const [baseNaira, setBaseNaira] = useState(tier ? String(tier.baseAmountKobo / 100) : "")
  const [stepNaira, setStepNaira] = useState(tier ? String(tier.stepAmountKobo / 100) : "0")

  function handleSubmit() {
    const payload = {
      ...(tier ? { id: tier.id } : {}),
      dayFrom: Number(dayFrom),
      dayTo: dayTo === "" ? null : Number(dayTo),
      baseAmountKobo: Math.round(parseFloat(baseNaira || "0") * 100),
      stepAmountKobo: Math.round(parseFloat(stepNaira || "0") * 100),
    }
    onSave(payload as StreakTier)
  }

  return (
    <div className="rounded-lg border border-primary bg-white p-4 space-y-3">
      {error && <p className="text-xs text-destructive">{error}</p>}
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="mb-1 block text-xs font-medium text-secondary-text">Day From</label>
          <input
            type="number"
            min="1"
            value={dayFrom}
            onChange={(e) => setDayFrom(e.target.value)}
            className="w-full rounded-md border border-border px-3 py-1.5 text-sm"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-secondary-text">Day To (blank = forever)</label>
          <input
            type="number"
            min="1"
            value={dayTo}
            onChange={(e) => setDayTo(e.target.value)}
            placeholder="Open-ended"
            className="w-full rounded-md border border-border px-3 py-1.5 text-sm"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-secondary-text">Base Amount (₦)</label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={baseNaira}
            onChange={(e) => setBaseNaira(e.target.value)}
            className="w-full rounded-md border border-border px-3 py-1.5 text-sm"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-secondary-text">Step per Day (₦)</label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={stepNaira}
            onChange={(e) => setStepNaira(e.target.value)}
            className="w-full rounded-md border border-border px-3 py-1.5 text-sm"
          />
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <button onClick={onCancel} className="rounded-md border border-border px-3 py-1 text-xs font-medium text-secondary-text">
          Cancel
        </button>
        <button
          onClick={handleSubmit}
          disabled={saving || !dayFrom || !baseNaira}
          className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
        >
          {saving ? "Saving..." : "Save"}
        </button>
      </div>
    </div>
  )
}

function SettingField({
  setting,
  onSave,
  saving,
  status,
}: {
  setting: SiteSetting
  onSave: (key: string, value: string) => void
  saving: boolean
  status?: "saved" | "error"
}) {
  const isKobo = setting.valueType === "number" && setting.key.endsWith("_kobo")

  // Kobo-denominated settings are stored and read as kobo everywhere
  // else in the app (pricing, wallet debits, etc.) - but admins think
  // in naira. This field shows/accepts naira and converts at the
  // boundary, so the stored value never changes shape.
  const [naira, setNaira] = useState(() => (isKobo ? String(Number(setting.value) / 100) : setting.value))
  const [value, setValue] = useState(setting.value)
  const dirty = isKobo ? naira !== String(Number(setting.value) / 100) : value !== setting.value

  function handleSave() {
    if (isKobo) {
      const kobo = Math.round(parseFloat(naira || "0") * 100)
      onSave(setting.key, String(kobo))
    } else {
      onSave(setting.key, value)
    }
  }

  return (
    <div className="rounded-lg border border-border bg-white p-4">
      <div className="mb-1 flex items-center justify-between">
        <label className="text-sm font-medium text-secondary-text">{setting.label}</label>
        <div className="flex items-center gap-2">
          {!dirty && status === "saved" && <span className="text-xs font-medium text-accent">Saved</span>}
          {status === "error" && <span className="text-xs font-medium text-red-600">Failed to save</span>}
          {dirty && (
            <button
              onClick={handleSave}
              disabled={saving}
              className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
            >
              {saving ? "Saving..." : "Save"}
            </button>
          )}
        </div>
      </div>
      {setting.description && <p className="mb-2 text-xs text-muted-foreground">{setting.description}</p>}

      {setting.valueType === "boolean" ? (
        <select
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="rounded-md border border-border px-3 py-1.5 text-sm"
        >
          <option value="true">On</option>
          <option value="false">Off</option>
        </select>
      ) : setting.key === "cashback_type" || setting.key === "deposit_bonus_type" || setting.key === "korapay_charge_type" ? (
        <select
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="rounded-md border border-border px-3 py-1.5 text-sm"
        >
          <option value="percentage">Percentage</option>
          <option value="flat">Flat amount</option>
        </select>
      ) : isKobo ? (
        <div className="relative">
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">₦</span>
          <input
            type="number"
            step="0.01"
            min="0"
            value={naira}
            onChange={(e) => setNaira(e.target.value)}
            className="w-full rounded-md border border-border py-1.5 pl-7 pr-3 text-sm"
          />
        </div>
      ) : (
        <input
          type={setting.valueType === "number" ? "number" : "text"}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="w-full rounded-md border border-border px-3 py-1.5 text-sm"
        />
      )}
    </div>
  )
}
