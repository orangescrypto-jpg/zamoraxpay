// app/(admin)/admin/providers/page.tsx
"use client"

import { useEffect, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import { cn } from "@/lib/utils"
import { Eye, EyeOff } from "lucide-react"

interface VtuProvider {
  providerKey: string
  label: string
  isEnabled: boolean
  priority: number
  supportsServices: string[]
  hasCredentials: boolean
  lastHealthStatus: string | null
}

interface ProviderBalance {
  providerKey: string
  balance?: { balance: number; bonusBalance: number; airtimeToCashBalance: number; currency: string }
  balanceKobo?: number
  thresholdKobo?: number
  lowBalance?: boolean
  lastHealthStatus?: string | null
  isEnabled?: boolean
  error?: string
}

interface PaymentProvider {
  providerKey: string
  label: string
  isEnabled: boolean
  priority: number
  hasCredentials: boolean
}

export default function AdminProvidersPage() {
  const [vtuProviders, setVtuProviders] = useState<VtuProvider[]>([])
  const [paymentProviders, setPaymentProviders] = useState<PaymentProvider[]>([])
  const [loading, setLoading] = useState(true)
  const [editingCreds, setEditingCreds] = useState<{ type: "vtu" | "payment"; key: string } | null>(null)
  const [credsFields, setCredsFields] = useState<Record<string, string>>({})
  const [visibleFields, setVisibleFields] = useState<Record<string, boolean>>({})
  const [credsLoading, setCredsLoading] = useState(false)
  // Provider balance card (mySubwallet): balance + low-balance flag + the
  // stored health status, so a 401 (bad token) or insufficient-balance error
  // shows up here too.
  const [providerBalances, setProviderBalances] = useState<Record<string, ProviderBalance>>({})
  const [balanceLoading, setBalanceLoading] = useState(false)

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  const BALANCE_PROVIDERS: { key: string; label: string }[] = [
    { key: "clubkonnect", label: "ClubKonnect" },
    { key: "mysubwallet", label: "mySubwallet" },
    { key: "inlomax", label: "Inlomax" },
    { key: "pairgate", label: "Pairgate" },
  ]

  async function loadProviderBalance() {
    setBalanceLoading(true)
    try {
      const headers = await getAuthHeader()
      const entries = await Promise.all(
        BALANCE_PROVIDERS.map(async ({ key }): Promise<[string, ProviderBalance]> => {
          try {
            const res = await fetch(`/api/admin/providers/vtu/balance?providerKey=${key}`, { headers })
            const data = await res.json()
            return [key, res.ok ? { ...data, providerKey: key } : { providerKey: key, error: data.error ?? "Could not read the balance" }]
          } catch {
            return [key, { providerKey: key, error: "Could not read the balance" }]
          }
        }),
      )
      setProviderBalances(Object.fromEntries(entries))
    } finally {
      setBalanceLoading(false)
    }
  }

  async function load() {
    const headers = await getAuthHeader()
    const [vtuRes, paymentRes] = await Promise.all([
      fetch("/api/admin/providers/vtu", { headers }),
      fetch("/api/admin/providers/payment", { headers }),
    ])
    const vtuData = await vtuRes.json()
    const paymentData = await paymentRes.json()
    setVtuProviders(vtuData.providers ?? [])
    setPaymentProviders(paymentData.providers ?? [])
    setLoading(false)
    loadProviderBalance()
  }

  useEffect(() => {
    load()
  }, [])

  async function toggleVtu(p: VtuProvider) {
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/providers/vtu", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ providerKey: p.providerKey, isEnabled: !p.isEnabled }),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      alert(data.error ?? `Failed to update ${p.label} (status ${res.status})`)
    }
    load()
  }

  async function togglePayment(p: PaymentProvider) {
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/providers/payment", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ providerKey: p.providerKey, isEnabled: !p.isEnabled }),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      alert(data.error ?? `Failed to update ${p.label} (status ${res.status})`)
    }
    load()
  }

  async function changePriority(type: "vtu" | "payment", providerKey: string, priority: number) {
    const headers = await getAuthHeader()
    const endpoint = type === "vtu" ? "/api/admin/providers/vtu" : "/api/admin/providers/payment"
    const res = await fetch(endpoint, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ providerKey, priority }),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      alert(data.error ?? `Failed to update priority (status ${res.status})`)
    }
    load()
  }

  // Field definitions per provider - label + key + whether it's a
  // secret (masked input) or plain text (e.g. baseUrl, testMode).
  // baseUrl is included for every VTU provider so an admin can
  // override the adapter's built-in default host without a redeploy
  // - left blank, the adapter falls back to its correct hardcoded
  // default, so there's no need to fill this in unless you actually
  // need to point at a different host.
  const VTU_CRED_NOTES: Record<string, string> = {
    vtugate:
      "VTUGate needs its own numeric service_id for each network. Paste them as JSON in Service IDs, using lowercase network names (mtn, glo, airtel, 9mobile), with separate airtime and data sections.",
    clubkonnect:
      "This one UserID + APIKey pair authenticates every ClubKonnect service (Airtime, Data, Cable TV, Electricity, Betting, ePIN) - there's nothing separate to enter per service.",
    inlomax:
      "One API Key authenticates every Inlomax service. Your webhook URL for Inlomax is set separately on their own dashboard (inlomax.com/app/developer), not here - paste your ZamoraxPay webhook endpoint there, pointing at /api/webhooks/inlomax.",
    nomba:
      "Nomba uses OAuth2, not a single API key: accountId, clientId and clientSecret all come from your Nomba dashboard (Developer > API Keys). The same credentials power wallet funding (virtual accounts) AND bill vending, and are stored separately for the two provider rows below. The Webhook Signature Key is the extra key you set when registering the webhook URL on Nomba's dashboard (Developer > Webhook Setup) - it is NOT one of the three API keys.",
    mysubwallet:
      "mySubwallet's API key is a token you generate ONCE: POST /api/user with HTTP Basic auth (your dashboard username:password) returns an AccessToken. Save ONLY that token here - never your dashboard password. Set Test Mode to true (or paste an sk_test_ key) to point at sandbox.mysubwallet.ng, where nothing is charged. The callback URL is set on THEIR dashboard (app.mysubwallet.ng), not here: paste https://<your-domain>/api/vtu/webhooks/mysubwallet/<MYSUBWALLET_WEBHOOK_SECRET> into the Callback URL field on their dashboard. After saving the key, press Sync on the Provider Plan Mappings page to load data plans, cable/exam IDs, discos and betting billers. Optional Sandbox Status field: set it to fail to simulate failures while testing in sandbox.",
  }

  const VTU_CRED_FIELDS: Record<string, { key: string; label: string; secret?: boolean; placeholder?: string }[]> = {
    cheapdatahub: [
      { key: "apiKey", label: "API Key", secret: true },
      { key: "baseUrl", label: "Base URL (leave blank for default)", placeholder: "https://www.cheapdatahub.ng/api/v1/resellers" },
    ],
    pairgate: [
      { key: "apiKey", label: "API Key", secret: true },
      { key: "baseUrl", label: "Base URL (leave blank for default)", placeholder: "https://pairgate.com/api/v1" },
      { key: "testMode", label: "Test Mode (\"true\" or \"false\")", placeholder: "false" },
    ],
    vtpass: [
      { key: "apiKey", label: "API Key", secret: true },
      { key: "secretKey", label: "Secret Key", secret: true },
      { key: "baseUrl", label: "Base URL (leave blank for default)" },
    ],
    vtung: [
      { key: "username", label: "Username" },
      { key: "password", label: "Password", secret: true },
      { key: "baseUrl", label: "Base URL (leave blank for default)" },
      {
        key: "epinDiscountPercent",
        label: "ePIN discount % off face value (e.g. 3 for 3% - VTU.ng has no live ePIN price list, so this is how its ePIN cost is computed)",
        placeholder: "3",
      },
      {
        key: "epinDiscountPercentByNetwork",
        label: "ePIN discount % by network (JSON, optional - overrides the flat % above per network)",
        placeholder: '{"MTN":3,"Airtel":2.5}',
      },
    ],
    vtugate: [
      { key: "apiKey", label: "API Key", secret: true },
      { key: "baseUrl", label: "Base URL (leave blank for default)", placeholder: "https://api.vtugate.com/api/v1" },
      { key: "serviceIds", label: "Service IDs (JSON)", placeholder: '{"airtime":{"mtn":"1","glo":"3"},"data":{"mtn":"5","glo":"7"}}' },
    ],
    connectbridge: [
      { key: "apiKey", label: "API Key", secret: true },
      { key: "baseUrl", label: "Base URL (leave blank for default)", placeholder: "https://connectbridge.com.ng/api" },
    ],
    clubkonnect: [
      { key: "userId", label: "UserID" },
      { key: "apiKey", label: "APIKey", secret: true },
      { key: "baseUrl", label: "Base URL (leave blank for default)", placeholder: "https://www.nellobytesystems.com" },
      {
        key: "epinDiscountPercent",
        label: "ePIN discount % off face value (e.g. 3 for 3% - ClubKonnect has no live ePIN price list, same as their airtime pricing, so this is how its ePIN cost is computed)",
        placeholder: "3",
      },
      {
        key: "epinDiscountPercentByNetwork",
        label: "ePIN discount % by network (JSON, optional - overrides the flat % above per network)",
        placeholder: '{"MTN":3,"Airtel":2.5}',
      },
    ],
    inlomax: [
      { key: "apiKey", label: "API Key", secret: true },
      { key: "baseUrl", label: "Base URL (leave blank for default)", placeholder: "https://inlomax.com/api" },
      { key: "testMode", label: "Test Mode (\"true\" or \"false\")", placeholder: "false" },
    ],
    nomba: [
      { key: "accountId", label: "Account ID", placeholder: "890022ce-bae0-45c1-9b9d-ee7872e6ca27" },
      { key: "clientId", label: "Client ID", secret: true },
      { key: "clientSecret", label: "Client Secret", secret: true },
      { key: "baseUrl", label: "Base URL (leave blank for default)", placeholder: "https://api.nomba.com" },
    ],
    mysubwallet: [
      { key: "apiKey", label: "API Key (AccessToken from POST /api/user)", secret: true },
      { key: "baseUrl", label: "Base URL (leave blank for default)", placeholder: "https://api.mysubwallet.ng" },
      { key: "testMode", label: "Test Mode (\"true\" or \"false\")", placeholder: "false" },
      { key: "sandboxStatus", label: "Sandbox Status (\"fail\" simulates failures in sandbox)", placeholder: "success" },
    ],
  }
  // Neither Korapay nor Paystack has a separate "webhook secret" - both
  // sign webhooks with this same Secret Key. A webhookSecret field used
  // to be shown here, but nothing in either adapter reads it anymore, so
  // it was removed to stop admins saving a value that does nothing.
  // Nomba is the exception that proved the rule: its webhook signature
  // key IS a separate dashboard-configured value, and its API uses an
  // OAuth2 accountId/clientId/clientSecret triple instead of one secret
  // key - so payment providers now get a per-provider field list just
  // like the VTU ones above.
  const PAYMENT_CRED_NOTES: Record<string, string> = {
    nomba: VTU_CRED_NOTES.nomba,
  }

  const PAYMENT_CRED_FIELDS: Record<string, { key: string; label: string; secret?: boolean; placeholder?: string }[]> = {
    korapay: [{ key: "secretKey", label: "Secret Key", secret: true }],
    paystack: [{ key: "secretKey", label: "Secret Key", secret: true }],
    nomba: [
      { key: "accountId", label: "Account ID", placeholder: "890022ce-bae0-45c1-9b9d-ee7872e6ca27" },
      { key: "clientId", label: "Client ID", secret: true },
      { key: "clientSecret", label: "Client Secret", secret: true },
      { key: "webhookSignatureKey", label: "Webhook Signature Key", secret: true },
      { key: "baseUrl", label: "Base URL (leave blank for default)", placeholder: "https://api.nomba.com" },
    ],
  }

  function fieldsFor(type: "vtu" | "payment", key: string) {
    const fallback = type === "vtu"
      ? [{ key: "apiKey", label: "API Key", secret: true }]
      : [{ key: "secretKey", label: "Secret Key", secret: true }]
    const map = type === "vtu" ? VTU_CRED_FIELDS : PAYMENT_CRED_FIELDS
    return map[key] ?? fallback
  }

  async function openVtuCredsEditor(p: VtuProvider) {
    setEditingCreds({ type: "vtu", key: p.providerKey })
    setCredsFields({})
    setVisibleFields({})

    if (!p.hasCredentials) return // nothing saved yet - blank fields is correct

    setCredsLoading(true)
    try {
      const headers = await getAuthHeader()
      const res = await fetch(`/api/admin/providers/vtu/credentials?providerKey=${p.providerKey}`, { headers })
      if (res.ok) {
        const data = await res.json()
        if (data.credentials) setCredsFields(data.credentials)
      }
      // On a non-OK response (e.g. not super_admin) we silently keep
      // blank fields rather than blocking the modal - the save itself
      // still enforces the super_admin check.
    } finally {
      setCredsLoading(false)
    }
  }

  async function openPaymentCredsEditor(p: PaymentProvider) {
    setEditingCreds({ type: "payment", key: p.providerKey })
    setCredsFields({})
    setVisibleFields({})

    if (!p.hasCredentials) return // nothing saved yet - blank fields is correct

    setCredsLoading(true)
    try {
      const headers = await getAuthHeader()
      const res = await fetch(`/api/admin/providers/payment/credentials?providerKey=${p.providerKey}`, { headers })
      if (res.ok) {
        const data = await res.json()
        if (data.credentials) setCredsFields(data.credentials)
      }
      // On a non-OK response (e.g. not super_admin) we silently keep
      // blank fields rather than blocking the modal - the save itself
      // still enforces the super_admin check.
    } finally {
      setCredsLoading(false)
    }
  }

  async function saveCredentials() {
    if (!editingCreds) return

    const headers = await getAuthHeader()
    const endpoint = editingCreds.type === "vtu" ? "/api/admin/providers/vtu" : "/api/admin/providers/payment"
    const res = await fetch(endpoint, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ providerKey: editingCreds.key, credentials: credsFields }),
    })

    if (!res.ok) {
      const data = await res.json()
      alert(data.error ?? "Failed to save credentials (super_admin role required)")
      return
    }

    setEditingCreds(null)
    load()
  }

  const ALL_VTU_SERVICES = [
    "airtime",
    "data",
    "cable",
    "electricity",
    "exam_pin",
    "epin",
    "betting",
    "international_topup",
    "bulk_sms",
    "esim",
    "airtime_to_cash",
  ] as const

  async function toggleService(p: VtuProvider, service: string) {
    const next = p.supportsServices.includes(service)
      ? p.supportsServices.filter((s) => s !== service)
      : [...p.supportsServices, service]

    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/providers/vtu", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ providerKey: p.providerKey, supportsServices: next }),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      alert(data.error ?? `Failed to update services for ${p.label} (status ${res.status}) - this requires super_admin`)
    }
    load()
  }

  return (
    <div className="p-6">
      <h1 className="mb-6 text-2xl font-heading font-bold">Providers</h1>

      {loading ? (
        <p className="text-muted-foreground">Loading...</p>
      ) : (
        <>
          <div className="mb-6 max-w-3xl rounded-lg border border-border bg-white p-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="font-heading font-semibold text-secondary-text">Provider wallet balances</h2>
                <p className="text-xs text-muted-foreground">
                  Live prepaid wallet balance at each provider. Low-balance alerts fire from the provider balance cron when a
                  balance drops below its threshold in Settings.
                </p>
              </div>
              <button
                onClick={loadProviderBalance}
                disabled={balanceLoading}
                className="shrink-0 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted/40 disabled:opacity-50"
              >
                {balanceLoading ? "Checking..." : "Refresh"}
              </button>
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {BALANCE_PROVIDERS.map(({ key, label }) => {
                const b = providerBalances[key]
                return (
                  <div key={key} className="rounded-md border border-border p-3">
                    <p className="text-sm font-medium text-secondary-text">
                      {label}
                      {b && b.isEnabled === false ? <span className="ml-2 text-xs font-normal text-muted-foreground">(disabled)</span> : null}
                    </p>
                    {balanceLoading && !b ? (
                      <p className="mt-1 text-sm text-muted-foreground">Loading...</p>
                    ) : b?.error ? (
                      <p className="mt-1 text-xs text-destructive">{b.error}</p>
                    ) : b?.balance ? (
                      <>
                        <p className={`mt-1 text-xl font-heading font-bold ${b.lowBalance ? "text-destructive" : "text-secondary-text"}`}>
                          {b.balance.currency} {b.balance.balance.toLocaleString()}
                        </p>
                        {key === "mysubwallet" && (
                          <p className="text-xs text-muted-foreground">
                            Bonus {b.balance.bonusBalance.toLocaleString()} · A2C wallet {b.balance.airtimeToCashBalance.toLocaleString()}
                          </p>
                        )}
                        {b.lowBalance && (
                          <p className="mt-1 text-xs font-medium text-amber-700">
                            Below the low-balance threshold. Top up this wallet to avoid failed purchases.
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="mt-1 text-sm text-muted-foreground">Press Refresh.</p>
                    )}
                  </div>
                )
              })}
            </div>
          </div>

          <h2 className="mb-3 font-heading font-semibold text-secondary-text">
            VTU Providers <span className="text-xs font-normal text-muted-foreground">(fallback order - lower number tried first)</span>
          </h2>
          <div className="mb-8 max-w-3xl space-y-2">
            {vtuProviders.map((p) => (
              <div key={p.providerKey} className="rounded-lg border border-border bg-white p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium text-secondary-text">{p.label}</p>
                    <p className="text-xs text-muted-foreground">
                      Supports: {p.supportsServices.join(", ") || "none"} ·{" "}
                      {p.hasCredentials ? "Credentials set" : "No credentials configured"}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <input
                      type="number"
                      value={p.priority}
                      onChange={(e) => changePriority("vtu", p.providerKey, parseInt(e.target.value, 10) || 0)}
                      className="w-16 rounded-md border border-border px-2 py-1 text-center text-sm"
                    />
                    <button
                      onClick={() => openVtuCredsEditor(p)}
                      className="text-sm text-primary hover:underline"
                    >
                      Set keys
                    </button>
                    <button
                      onClick={() => toggleVtu(p)}
                      className={cn("h-6 w-11 rounded-full transition-colors", p.isEnabled ? "bg-accent" : "bg-muted")}
                    >
                      <span
                        className={cn(
                          "block h-5 w-5 translate-x-0.5 rounded-full bg-white transition-transform",
                          p.isEnabled ? "translate-x-5" : "",
                        )}
                      />
                    </button>
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-border pt-3">
                  {ALL_VTU_SERVICES.map((service) => (
                    <label key={service} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={p.supportsServices.includes(service)}
                        onChange={() => toggleService(p, service)}
                        className="h-3.5 w-3.5"
                      />
                      {service}
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>

          <h2 className="mb-3 font-heading font-semibold text-secondary-text">Payment Providers</h2>
          <div className="max-w-3xl space-y-2">
            {paymentProviders.map((p) => (
              <div key={p.providerKey} className="rounded-lg border border-border bg-white p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium text-secondary-text">{p.label}</p>
                    <p className="text-xs text-muted-foreground">
                      {p.hasCredentials ? "Credentials set" : "No credentials configured"}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <input
                      type="number"
                      value={p.priority}
                      onChange={(e) => changePriority("payment", p.providerKey, parseInt(e.target.value, 10) || 0)}
                      className="w-16 rounded-md border border-border px-2 py-1 text-center text-sm"
                    />
                    <button
                      onClick={() => openPaymentCredsEditor(p)}
                      className="text-sm text-primary hover:underline"
                    >
                      Set keys
                    </button>
                    <button
                      onClick={() => togglePayment(p)}
                      className={cn("h-6 w-11 rounded-full transition-colors", p.isEnabled ? "bg-accent" : "bg-muted")}
                    >
                      <span
                        className={cn(
                          "block h-5 w-5 translate-x-0.5 rounded-full bg-white transition-transform",
                          p.isEnabled ? "translate-x-5" : "",
                        )}
                      />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {editingCreds && (
        <div className="fixed inset-0 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-lg bg-white p-5">
            <h3 className="mb-3 font-heading font-semibold">Set credentials - {editingCreds.key}</h3>
            {editingCreds.type === "vtu" && VTU_CRED_NOTES[editingCreds.key] && (
              <p className="mb-3 rounded-md bg-muted/40 p-2 text-xs text-muted-foreground">
                {VTU_CRED_NOTES[editingCreds.key]}
              </p>
            )}
            {editingCreds.type === "payment" && PAYMENT_CRED_NOTES[editingCreds.key] && (
              <p className="mb-3 rounded-md bg-muted/40 p-2 text-xs text-muted-foreground">
                {PAYMENT_CRED_NOTES[editingCreds.key]}
              </p>
            )}
            {credsLoading ? (
              <p className="mb-4 text-sm text-muted-foreground">Loading saved credentials…</p>
            ) : (
              <div className="mb-4 space-y-3">
                {fieldsFor(editingCreds.type, editingCreds.key).map((f) => (
                  <label key={f.key} className="block text-xs text-muted-foreground">
                    {f.label}
                    <div className="relative mt-1">
                      <input
                        type={f.secret && !visibleFields[f.key] ? "password" : "text"}
                        value={credsFields[f.key] ?? ""}
                        onChange={(e) => setCredsFields({ ...credsFields, [f.key]: e.target.value })}
                        placeholder={f.placeholder}
                        autoComplete="off"
                        className="w-full rounded-md border border-border px-3 py-1.5 pr-9 font-mono text-sm"
                      />
                      {f.secret && (
                        <button
                          type="button"
                          onClick={() => setVisibleFields({ ...visibleFields, [f.key]: !visibleFields[f.key] })}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-secondary-text"
                          aria-label={visibleFields[f.key] ? `Hide ${f.label}` : `Show ${f.label}`}
                        >
                          {visibleFields[f.key] ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                      )}
                    </div>
                  </label>
                ))}
                <p className="text-xs text-muted-foreground">
                  Leaving a field blank and saving clears that field. Fields you don't touch keep their saved value.
                </p>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setEditingCreds(null)}
                className="rounded-md border border-border px-4 py-2 text-sm"
              >
                Cancel
              </button>
              <button
                onClick={saveCredentials}
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
