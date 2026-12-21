// app/(dashboard)/dashboard/services/airtime-to-cash/page.tsx
// Airtime to Cash (Phase 8): TWO modes behind the same page.
//
// API mode (mySubwallet enabled for airtime_to_cash): the guided flow from
// their docs - MTN/Airtel via the 3-step OTP + Share PIN flow, Glo via the
// one-time sign-in link + dial code, and the debit-SMS claim when a
// transfer fails or stays pending 30+ minutes. The user's wallet is
// credited automatically at the admin-set rate when a2c.success lands on
// our signed callback - never twice for the same transfer.
//
// Fallback mode (no API provider): the original off-platform info page
// controlled by the airtime_to_cash flag and site settings.
"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { ResultBanner } from "@/components/ui/result-banner"
import { BillerPicker } from "@/components/dashboard/BillerPicker"
import { StepHeader } from "@/components/dashboard/StepHeader"
import A2cWalletCard from "@/components/dashboard/A2cWalletCard"
import { Phone, Mail, Info, ExternalLink, Upload, CheckCircle2, Clock3 } from "lucide-react"

interface A2cConfig {
  enabled: boolean
  apiMode: boolean
  discountPercent: number
  contactPhone: string
  contactEmail: string
}

interface TransferRow {
  id: string
  network: string
  phone: string
  amountNaira: number
  creditedKobo: number
  step: string
  status: string
  dialCode: string | null
  gloLink: string | null
  createdAt: string
}

function CopyDialCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard?.writeText(code)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {}
      }}
      className="rounded border border-border px-2 py-1 text-xs font-medium"
    >
      {copied ? "Copied" : "Copy dial code"}
    </button>
  )
}

export default function AirtimeToCashPage() {
  const [config, setConfig] = useState<A2cConfig | null>(null)
  const [loading, setLoading] = useState(true)

  // API-mode state
  const [flow, setFlow] = useState<"mtn_airtel" | "glo">("mtn_airtel")
  const [network, setNetwork] = useState("MTN")
  const [phone, setPhone] = useState("")
  const [otp, setOtp] = useState("")
  const [amount, setAmount] = useState("")
  const [sharePin, setSharePin] = useState("")
  const [transferId, setTransferId] = useState<string | null>(null)
  const [lineBalance, setLineBalance] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ success: boolean; text: string } | null>(null)
  const [transfers, setTransfers] = useState<TransferRow[]>([])
  const [gloTransfer, setGloTransfer] = useState<TransferRow | null>(null)
  const [gloStatus, setGloStatus] = useState<string | null>(null)
  const claimInputRef = useRef<HTMLInputElement>(null)
  const [claimAmount, setClaimAmount] = useState("")

  const authHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token ?? ""}` }
  }, [])

  const loadHistory = useCallback(async () => {
    try {
      const headers = await authHeader()
      const res = await fetch("/api/airtime-to-cash/flow", { headers })
      if (res.ok) setTransfers((await res.json()).transfers ?? [])
    } catch {}
  }, [authHeader])

  useEffect(() => {
    ;(async () => {
      try {
        const res = await fetch("/api/airtime-to-cash")
        setConfig(await res.json())
      } finally {
        setLoading(false)
      }
    })()
    loadHistory()
  }, [loadHistory])

  async function post(action: string, body: Record<string, unknown>) {
    setBusy(true)
    setMessage(null)
    try {
      const headers = await authHeader()
      const res = await fetch("/api/airtime-to-cash/flow", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ action, ...body }),
      })
      const data = await res.json()
      return { ok: res.ok, data }
    } catch (err) {
      return { ok: false, data: { message: err instanceof Error ? err.message : "Request failed" } }
    } finally {
      setBusy(false)
    }
  }

  async function startOtp() {
    const res = await post("start", { network, phone: phone.trim() })
    if (res.ok && res.data.success) {
      setTransferId(res.data.transferId)
      setMessage({ success: true, text: res.data.message })
    } else {
      setMessage({ success: false, text: res.data.message ?? res.data.error ?? "Could not send the OTP" })
    }
  }

  async function confirmOtp() {
    const res = await post("confirm", { transferId, otp: otp.trim() })
    if (res.ok && res.data.success) {
      setLineBalance(res.data.balance ?? null)
      setMessage({ success: true, text: res.data.message })
    } else {
      setMessage({ success: false, text: res.data.message ?? res.data.error ?? "Could not confirm the OTP" })
    }
  }

  async function convert() {
    const res = await post("convert", { transferId, amount: Number(amount), sharePin: sharePin.trim() })
    setMessage({
      success: Boolean(res.data.success),
      text: res.data.message ?? res.data.error ?? "Conversion submitted",
    })
    if (res.data.success) {
      setTransferId(null)
      setOtp("")
      setSharePin("")
      setLineBalance(null)
      void loadHistory()
    }
  }

  async function startGlo() {
    const res = await post("glo_start", { phone: phone.trim(), amount: Number(amount) })
    if (res.ok && res.data.success) {
      setMessage({ success: true, text: res.data.message })
      setGloTransfer({
        id: res.data.transferId,
        network: "GLO",
        phone: phone.trim(),
        amountNaira: Number(amount),
        creditedKobo: 0,
        step: "glo_link_sent",
        status: "pending",
        dialCode: null,
        gloLink: res.data.link ?? null,
        createdAt: "",
      })
    } else {
      setMessage({ success: false, text: res.data.message ?? res.data.error ?? "Could not start the Glo conversion" })
    }
  }

  async function checkGlo() {
    if (!gloTransfer) return
    const res = await post("glo_check", { transferId: gloTransfer.id })
    if (res.ok && res.data.success) {
      setGloStatus(res.data.message)
      if (res.data.dialCode) setGloTransfer({ ...gloTransfer, dialCode: res.data.dialCode })
    } else {
      setGloStatus(res.data.message ?? res.data.error ?? null)
    }
  }

  async function submitClaim() {
    if (!gloTransfer || !claimInputRef.current?.files?.[0]) {
      setMessage({ success: false, text: "Upload the debit SMS screenshot first" })
      return
    }
    setBusy(true)
    setMessage(null)
    try {
      const headers = await authHeader()
      const form = new FormData()
      form.append("transferId", gloTransfer.id)
      form.append("amount", claimAmount || String(gloTransfer.amountNaira))
      form.append("smsImage", claimInputRef.current.files[0])
      const res = await fetch("/api/airtime-to-cash/claim", { method: "POST", headers, body: form })
      const data = await res.json()
      setMessage({ success: Boolean(data.success), text: data.message ?? data.error ?? "Claim submitted" })
      void loadHistory()
    } catch (err) {
      setMessage({ success: false, text: err instanceof Error ? err.message : "Claim failed" })
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return <div className="container max-w-md py-8 text-secondary/60">Loading...</div>
  }

  if (!config?.enabled) {
    return (
      <div className="container max-w-md py-8">
        <h1 className="mb-4 text-2xl font-heading font-bold text-secondary">Airtime to Cash</h1>
        <div className="rounded-md border border-border bg-muted/40 p-4 text-sm text-secondary/70">
          This service is currently unavailable. Please check back later.
        </div>
      </div>
    )
  }

  const hasContact = config.contactPhone || config.contactEmail

  // ── Off-platform fallback (unchanged behavior) ───────────────────────
  if (!config.apiMode) {
    return (
      <div className="container max-w-md py-8">
        <h1 className="mb-2 text-2xl font-heading font-bold text-secondary">Airtime to Cash</h1>
        <p className="mb-6 text-sm text-secondary/70">
          Convert unused airtime into cash. This is handled directly by our team, reach out using the
          details below to get started.
        </p>

        <div className="mb-6 rounded-md border border-primary/30 bg-primary/5 p-4">
          <p className="text-sm text-secondary/70">You get</p>
          <p className="text-3xl font-heading font-bold text-primary">{config.discountPercent}%</p>
          <p className="text-xs text-secondary/60">of your airtime value, paid as cash</p>
        </div>

        {hasContact ? (
          <div className="space-y-3">
            {config.contactPhone && (
              <a href={`tel:${config.contactPhone}`} className="flex items-center gap-3 rounded-md border border-border p-4 hover:bg-muted/40">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-blue-50 text-blue-600">
                  <Phone className="h-5 w-5" />
                </span>
                <div>
                  <p className="text-sm font-medium text-secondary">Call or WhatsApp</p>
                  <p className="text-sm text-secondary/70">{config.contactPhone}</p>
                </div>
              </a>
            )}
            {config.contactEmail && (
              <a href={`mailto:${config.contactEmail}`} className="flex items-center gap-3 rounded-md border border-border p-4 hover:bg-muted/40">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-violet-50 text-violet-600">
                  <Mail className="h-5 w-5" />
                </span>
                <div>
                  <p className="text-sm font-medium text-secondary">Email</p>
                  <p className="text-sm text-secondary/70">{config.contactEmail}</p>
                </div>
              </a>
            )}
          </div>
        ) : (
          <div className="rounded-md border border-border bg-muted/40 p-4 text-sm text-secondary/70">
            Contact details haven&apos;t been set up yet. Please check back later.
          </div>
        )}

        <div className="mt-6 flex gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
          <Info className="h-4 w-4 shrink-0" />
          <p>
            This exchange happens directly with our team outside the app, we don&apos;t process it through
            your wallet. Only deal with the official contact shown above.
          </p>
        </div>
      </div>
    )
  }

  // ── API mode (mySubwallet) ───────────────────────────────────────────
  return (
    <div className="container max-w-md py-8">
      <h1 className="mb-1 text-2xl font-heading font-bold text-secondary">Airtime to Cash</h1>
      <p className="mb-4 text-sm text-secondary/70">
        Convert airtime from your line straight into cash - you get {config.discountPercent}% of the face value, credited to
        your Airtime-to-Cash balance below.
      </p>

      {/* The A2C balance is its own withdrawable pool, separate from the
          main wallet. Withdraw to bank or transfer to the main wallet
          right here. */}
      <A2cWalletCard />

      <StepHeader
        steps={flow === "glo" ? ["Link", "Dial code", "Credited"] : ["OTP", "Share PIN", "Credited"]}
        current={message?.success ? 2 : transferId || gloTransfer ? 1 : 0}
        className="mb-4"
      />

      {message && (
        <ResultBanner
          className="mb-4"
          variant={message.success ? "success" : "error"}
          message={message.text}
          onDismiss={() => setMessage(null)}
        />
      )}

      <div className="mb-4 grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => setFlow("mtn_airtel")}
          className={`rounded-xl border px-3 py-2.5 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${flow === "mtn_airtel" ? "border-primary bg-primary/10 text-primary ring-1 ring-primary" : "border-border text-secondary-text"}`}
          aria-pressed={flow === "mtn_airtel"}
        >
          MTN / Airtel
        </button>
        <button
          type="button"
          onClick={() => setFlow("glo")}
          className={`rounded-xl border px-3 py-2.5 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${flow === "glo" ? "border-primary bg-primary/10 text-primary ring-1 ring-primary" : "border-border text-secondary-text"}`}
          aria-pressed={flow === "glo"}
        >
          Glo
        </button>
      </div>

      {flow === "mtn_airtel" ? (
        <div className="space-y-4">
          <div>
            <label className="mb-1 block text-sm font-medium text-secondary">Network</label>
            <BillerPicker
              options={[
                { value: "MTN", label: "MTN" },
                { value: "Airtel", label: "Airtel" },
              ]}
              value={network}
              onChange={setNetwork}
              logoKind="network"
              columns={2}
              ariaLabel="Network"
            />
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium text-secondary">Your {network} line</label>
            <input
              value={phone}
              onChange={(e) => setPhone(e.target.value.replace(/\D/g, "").slice(0, 11))}
              placeholder="08012345678"
              inputMode="numeric"
              className="w-full rounded-md border border-border px-3 py-2 text-sm"
            />
            <p className="mt-1 text-xs text-muted-foreground">The network sends an OTP to this line. Minimum ₦50.</p>
          </div>
          {!transferId ? (
            <button
              type="button"
              onClick={startOtp}
              disabled={busy || phone.length !== 11}
              className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {busy ? "Sending..." : "Send OTP to my line"}
            </button>
          ) : (
            <>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">Enter the OTP</label>
                <input
                  value={otp}
                  onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))}
                  placeholder={network === "MTN" ? "6-digit OTP" : "4-digit OTP"}
                  inputMode="numeric"
                  className="w-full rounded-md border border-border px-3 py-2 text-sm"
                />
                <button
                  type="button"
                  onClick={confirmOtp}
                  disabled={busy || !otp}
                  className="mt-2 w-full rounded-md border border-primary bg-primary/5 py-2 text-sm font-medium text-primary disabled:opacity-50"
                >
                  Confirm OTP
                </button>
              </div>
              {lineBalance && (
                <p className="rounded-md bg-muted/50 p-2 text-xs text-secondary">Line airtime balance: {lineBalance}</p>
              )}
              {lineBalance && (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="mb-1 block text-sm font-medium text-secondary">Amount (₦)</label>
                      <input
                        value={amount}
                        onChange={(e) => setAmount(e.target.value.replace(/\D/g, ""))}
                        inputMode="numeric"
                        className="w-full rounded-md border border-border px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-sm font-medium text-secondary">Share PIN</label>
                      <input
                        value={sharePin}
                        onChange={(e) => setSharePin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                        placeholder="4-digit *321# PIN"
                        inputMode="numeric"
                        type="password"
                        className="w-full rounded-md border border-border px-3 py-2 text-sm"
                      />
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    You&apos;ll receive {formatNaira(Math.round((Number(amount || 0) * 100 * config.discountPercent) / 100))} in your wallet when it completes.
                  </p>
                  <button
                    type="button"
                    onClick={convert}
                    disabled={busy || !amount || sharePin.length !== 4}
                    className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
                  >
                    {busy ? "Converting..." : "Convert to cash"}
                  </button>
                </>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {!gloTransfer ? (
            <>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">Your Glo line</label>
                <input
                  value={phone}
                  onChange={(e) => setPhone(e.target.value.replace(/\D/g, "").slice(0, 11))}
                  placeholder="08012345678"
                  inputMode="numeric"
                  className="w-full rounded-md border border-border px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">Amount (₦100 to ₦10,000)</label>
                <input
                  value={amount}
                  onChange={(e) => setAmount(e.target.value.replace(/\D/g, ""))}
                  inputMode="numeric"
                  className="w-full rounded-md border border-border px-3 py-2 text-sm"
                />
              </div>
              <button
                type="button"
                onClick={startGlo}
                disabled={busy || phone.length !== 11 || !amount}
                className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
              >
                {busy ? "Starting..." : "Get my Glo sign-in link"}
              </button>
            </>
          ) : (
            <>
              {gloTransfer.gloLink && (
                <a
                  href={gloTransfer.gloLink}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center justify-between rounded-md border border-primary/40 bg-primary/5 p-3 text-sm font-semibold text-primary"
                >
                  Open the Glo sign-in page (one-time link)
                  <ExternalLink className="h-4 w-4" />
                </a>
              )}
              <p className="text-xs text-muted-foreground">
                Sign in with your Glo Caf&eacute; password on that page, then dial the code shown to send the airtime. The
                link expires in 15 minutes and only one Glo transfer can be open at a time.
              </p>
              <button
                type="button"
                onClick={checkGlo}
                disabled={busy}
                className="w-full rounded-md border border-primary bg-primary/5 py-2 text-sm font-medium text-primary disabled:opacity-50"
              >
                {busy ? "Checking..." : "Check progress / get my dial code"}
              </button>
              {gloStatus && <p className="text-xs text-secondary">{gloStatus}</p>}
              {gloTransfer.dialCode && (
                <div className="flex items-center justify-between gap-2 rounded-md bg-muted/50 p-3">
                  <span className="font-mono text-sm font-semibold text-secondary-text">{gloTransfer.dialCode}</span>
                  <CopyDialCode code={gloTransfer.dialCode} />
                </div>
              )}
              <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100">
                <p className="mb-2 flex items-center gap-1 font-semibold">
                  <Info className="h-3.5 w-3.5" /> Airtime left your line but no cash?
                </p>
                <p className="mb-2">
                  Submit the network&apos;s debit SMS and our team confirms it - usually within 24 hours.
                </p>
                <input ref={claimInputRef} type="file" accept="image/jpeg,image/png,image/webp,image/heic" className="mb-2 block w-full text-xs" aria-label="Debit SMS screenshot" />
                <input
                  value={claimAmount}
                  onChange={(e) => setClaimAmount(e.target.value.replace(/\D/g, ""))}
                  placeholder={`Amount debited (default ₦${gloTransfer.amountNaira})`}
                  inputMode="numeric"
                  className="mb-2 w-full rounded-md border border-amber-300 px-2 py-1.5 text-xs"
                />
                <button
                  type="button"
                  onClick={submitClaim}
                  disabled={busy}
                  className="inline-flex items-center gap-1 rounded-md bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                >
                  <Upload className="h-3 w-3" /> Submit claim
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {transfers.length > 0 && (
        <div className="mt-8">
          <h2 className="mb-3 text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">Recent conversions</h2>
          <div className="space-y-2">
            {transfers.slice(0, 8).map((t) => (
              <div key={t.id} className="flex items-center justify-between rounded-lg border border-border bg-card p-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-secondary-text">
                    {t.network} - ₦{t.amountNaira.toLocaleString()}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t.creditedKobo > 0 ? `Credited ${formatNaira(t.creditedKobo)}` : t.status}
                    {t.step === "claim_submitted" ? " - claim under review" : ""}
                  </p>
                </div>
                {t.status === "success" ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                ) : (
                  <Clock3 className="h-4 w-4 shrink-0 text-muted-foreground" />
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
