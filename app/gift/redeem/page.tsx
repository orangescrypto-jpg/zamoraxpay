// app/gift/redeem/page.tsx
// Redeem a gift. Lives OUTSIDE the authenticated (dashboard) group so a
// share link works for logged-out visitors too:
//   - Logged out: "Log in or create an account to redeem this gift." with
//     Log in and Sign up buttons. No gift details are shown before login.
//     The code is kept in sessionStorage and the visitor is returned here
//     after login or signup.
//   - Logged in: 3 steps. Check code -> details (phone/smartcard/meter,
//     with provider verification for smartcard and meter) -> confirm.
"use client"

import { Suspense, useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { useAuth } from "@/hooks/useAuth"
import { createClient } from "@/src/services/providers/supabase/client"
import { normalizeNgPhone } from "@/lib/phoneNormalize"
import { detectNetwork, matchesSelectedNetwork } from "@/lib/networkDetect"

const CODE_STORAGE_KEY = "zp_gift_redeem_code"
const NETWORKS = ["MTN", "Airtel", "Glo", "9mobile"]

interface CheckResult {
  found: boolean
  status: string
  message?: string
  error?: string
  type?: string
  typeLabel?: string
  networkOrBiller?: string | null
  planLabel?: string | null
  amountLabel?: string
  quantity?: number
  sharedMessage?: string | null
  expiresAt?: string
  isShared?: boolean
  slotsLeft?: number | null
  maxRedemptions?: number | null
}

interface VerifyResult {
  available?: boolean
  verified?: boolean
  name?: string
  address?: string
  message?: string
}

interface DeliveredData {
  pins?: { pin: string; serialNumber?: string }[]
  token?: string
  deliveryNote?: string
  units?: string
  [key: string]: unknown
}

function RedeemInner() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const { user, loading: authLoading } = useAuth()
  const [code, setCode] = useState("")
  const [step, setStep] = useState<1 | 2 | 3>(1)
  const [checking, setChecking] = useState(false)
  const [check, setCheck] = useState<CheckResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Step 2 details.
  const [deliveryPhone, setDeliveryPhone] = useState("")
  const [airtimeNetwork, setAirtimeNetwork] = useState<string | null>(null)
  const [meterType, setMeterType] = useState<"prepaid" | "postpaid">("prepaid")
  const [verification, setVerification] = useState<VerifyResult | null>(null)
  const [verifying, setVerifying] = useState(false)

  // Step 3 result.
  const [redeeming, setRedeeming] = useState(false)
  const [redeemed, setRedeemed] = useState<{ message: string; pending: boolean; deliveredData?: DeliveredData | null } | null>(null)

  const authHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token ?? ""}` }
  }, [])

  // Deep link: /gift/redeem?code=XXXX pre-fills and auto-checks. Keep the
  // code in sessionStorage so a login/signup round trip comes back to it.
  useEffect(() => {
    const fromUrl = searchParams.get("code")
    if (fromUrl) {
      try { sessionStorage.setItem(CODE_STORAGE_KEY, fromUrl) } catch {}
      setCode(fromUrl)
    } else {
      try {
        const saved = sessionStorage.getItem(CODE_STORAGE_KEY)
        if (saved) setCode(saved)
      } catch {}
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function checkCode(inputCode?: string) {
    const value = (inputCode ?? code).trim()
    if (!value || checking) return
    setChecking(true)
    setError(null)
    setCheck(null)
    setStep(1)
    try {
      const headers = await authHeader()
      const res = await fetch("/api/gifts/check", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ code: value }),
      })
      const data: CheckResult = await res.json().catch(() => ({ found: false, status: "invalid" }))
      setCheck(data)
      if (data.found && data.status === "active") {
        setStep(2)
      } else {
        setError(data.message ?? data.error ?? "This code is not valid. Check the code and try again.")
      }
    } catch {
      setError("Could not check the code. Check your internet connection and try again.")
    } finally {
      setChecking(false)
    }
  }

  // Smartcard / meter verification (step 2), debounced like the buy pages.
  useEffect(() => {
    if (step !== 2 || !check) return
    if (check.type !== "cable" && check.type !== "electricity") return
    if (!deliveryPhone || deliveryPhone.replace(/\D/g, "").length < 8) {
      setVerification(null)
      return
    }
    setVerification(null)
    const handle = setTimeout(async () => {
      setVerifying(true)
      try {
        const headers = await authHeader()
        const url = check.type === "cable" ? "/api/verify/smartcard" : "/api/verify/meter"
        const body = check.type === "cable"
          ? { biller: check.networkOrBiller, smartcardNumber: deliveryPhone.replace(/\D/g, "") }
          : { biller: check.networkOrBiller, meterNumber: deliveryPhone.replace(/\D/g, ""), meterType }
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(body),
        })
        if (res.ok) setVerification(await res.json())
      } catch {
        setVerification(null)
      } finally {
        setVerifying(false)
      }
    }, 600)
    return () => clearTimeout(handle)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deliveryPhone, step, check, meterType])

  // Network mismatch warning for data gifts: a warning only, since ported
  // numbers can look wrong. The provider and server have the final say.
  const networkWarning = useMemo(() => {
    if (!check || check.type !== "data" || !check.networkOrBiller) return null
    if (!deliveryPhone || deliveryPhone.replace(/\D/g, "").length < 11) return null
    if (!matchesSelectedNetwork(deliveryPhone, check.networkOrBiller as any)) {
      return `This gift is for ${check.networkOrBiller} only. Please enter a ${check.networkOrBiller} number.`
    }
    return null
  }, [check, deliveryPhone])

  const detected = deliveryPhone ? detectNetwork(deliveryPhone) : null

  async function redeem() {
    if (!check || redeeming) return
    setRedeeming(true)
    setError(null)
    try {
      const headers = await authHeader()
      const res = await fetch("/api/gifts/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          code: code.trim(),
          deliveryPhone: check.type === "cable" || check.type === "electricity" ? deliveryPhone.replace(/\D/g, "") : normalizeNgPhone(deliveryPhone),
          network: check.type === "airtime" ? (airtimeNetwork ?? detected ?? "MTN") : undefined,
          meterType: check.type === "electricity" ? meterType : undefined,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(data.error ?? "Could not redeem this gift. Try again in a moment.")
      }
      setRedeemed({ message: data.message ?? "Gift redeemed.", pending: Boolean(data.pending), deliveredData: data.deliveredData })
      try { sessionStorage.removeItem(CODE_STORAGE_KEY) } catch {}
      setStep(3)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not redeem this gift.")
    } finally {
      setRedeeming(false)
    }
  }

  const needsPhone = check?.type === "airtime" || check?.type === "data"
  const needsSmartcard = check?.type === "cable"
  const needsMeter = check?.type === "electricity"

  return (
    <div className="container max-w-md py-10">
      <h1 className="mb-2 text-2xl font-heading font-bold text-secondary-text">Redeem a Gift</h1>
      <p className="mb-6 text-sm text-muted-foreground">Enter the gift code you received to claim it.</p>

      {error && <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">{error}</div>}

      {redeemed ? (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-5 dark:border-emerald-900/60 dark:bg-emerald-950/40">
          <p className="text-3xl">{redeemed.pending ? "⏳" : "🎉"}</p>
          <h2 className="mt-2 text-lg font-heading font-bold text-secondary-text">{redeemed.pending ? "Your gift is on its way" : "Gift redeemed"}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{redeemed.message}</p>

          {/* Exam PINs / electricity token: shown once here, kept in history. */}
          {redeemed.deliveredData?.pins && redeemed.deliveredData.pins.length > 0 && (
            <div className="mt-4 space-y-2">
              <p className="text-sm font-semibold text-secondary-text">Your PIN{redeemed.deliveredData.pins.length > 1 ? "s" : ""}</p>
              {redeemed.deliveredData.pins.map((p, i) => (
                <div key={i} className="flex items-center justify-between gap-2 rounded-md bg-white px-3 py-2 font-mono text-sm dark:bg-card">
                  <span className="tracking-widest">{p.pin}</span>
                  <button type="button" onClick={() => navigator.clipboard?.writeText(p.pin).catch(() => {})} className="shrink-0 rounded border border-border px-2 py-1 font-sans text-xs">Copy</button>
                </div>
              ))}
            </div>
          )}
          {redeemed.deliveredData?.token && (
            <div className="mt-4">
              <p className="text-sm font-semibold text-secondary-text">Your prepaid token</p>
              <div className="mt-1 flex items-center justify-between gap-2 rounded-md bg-white px-3 py-2 font-mono text-sm dark:bg-card">
                <span className="break-all tracking-widest">{redeemed.deliveredData.token}</span>
                <button type="button" onClick={() => navigator.clipboard?.writeText(String(redeemed.deliveredData?.token)).catch(() => {})} className="shrink-0 rounded border border-border px-2 py-1 font-sans text-xs">Copy</button>
              </div>
              {redeemed.deliveredData?.units ? <p className="mt-1 text-xs text-muted-foreground">{String(redeemed.deliveredData.units)}</p> : null}
            </div>
          )}
          {redeemed.deliveredData?.deliveryNote && (
            <div className="mt-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">{String(redeemed.deliveredData.deliveryNote)}</div>
          )}

          <div className="mt-5 grid grid-cols-2 gap-2">
            <Link href="/history" className="rounded-md bg-primary py-2 text-center text-sm font-medium text-primary-foreground">Go to history</Link>
            <Link href="/gifts" className="rounded-md border border-border py-2 text-center text-sm font-medium">My Gifts</Link>
          </div>
        </div>
      ) : (
        <>
          <div className="rounded-xl border border-border p-4">
            <label className="mb-1 block text-sm font-medium text-secondary-text">Gift code</label>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="ZP-XXXXX-XXXXX"
              autoCapitalize="characters"
              className="w-full rounded-md border border-border px-3 py-3 font-mono text-lg tracking-widest"
            />
            <button
              type="button"
              onClick={() => checkCode()}
              disabled={checking || authLoading || !code.trim() || !user}
              className="mt-3 w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {checking ? "Checking..." : "Check code"}
            </button>
            {!user && !authLoading && (
              <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                <p className="font-medium">Log in or create an account to redeem this gift.</p>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      try { sessionStorage.setItem(CODE_STORAGE_KEY, code.trim()) } catch {}
                      router.push(`/login?redirect=${encodeURIComponent("/gift/redeem")}`)
                    }}
                    className="rounded-md bg-primary py-2 text-sm font-medium text-primary-foreground"
                  >
                    Log in
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      try { sessionStorage.setItem(CODE_STORAGE_KEY, code.trim()) } catch {}
                      router.push(`/signup?redirect=${encodeURIComponent("/gift/redeem")}`)
                    }}
                    className="rounded-md border border-border py-2 text-sm font-medium"
                  >
                    Sign up
                  </button>
                </div>
              </div>
            )}
          </div>

          {step >= 2 && check?.found && check.status === "active" && (
            <div className="mt-4 rounded-xl border border-border p-4">
              <div className="rounded-md bg-muted/40 p-3 text-sm">
                <p className="font-semibold text-secondary-text">{check.typeLabel ?? "Gift"}</p>
                {check.isShared && check.slotsLeft != null && check.maxRedemptions != null && (
                  <p className="mt-0.5 text-xs font-medium text-primary">Shared gift: {check.slotsLeft} of {check.maxRedemptions} left. One per person.</p>
                )}
                <p className="mt-0.5 text-muted-foreground">
                  {check.planLabel ? `${check.planLabel} · ` : ""}
                  {check.networkOrBiller ? `${check.networkOrBiller} · ` : ""}
                  {check.amountLabel ?? ""}
                  {check.quantity && check.quantity > 1 ? ` x ${check.quantity}` : ""}
                </p>
                {check.sharedMessage && <p className="mt-2 italic text-secondary-text">&ldquo;{check.sharedMessage}&rdquo;</p>}
                <p className="mt-1 text-xs text-muted-foreground">Expires {check.expiresAt ? String(check.expiresAt).slice(0, 10) : ""}</p>
              </div>

              {(needsPhone || needsSmartcard || needsMeter) && (
                <div className="mt-4 space-y-3">
                  <div>
                    <label className="mb-1 block text-sm font-medium text-secondary-text">
                      {needsSmartcard ? "Smartcard number" : needsMeter ? "Meter number" : "Phone number"}
                    </label>
                    <input
                      value={deliveryPhone}
                      onChange={(e) => setDeliveryPhone(needsPhone ? normalizeNgPhone(e.target.value) : e.target.value.replace(/[^\d]/g, ""))}
                      placeholder={needsSmartcard ? "Smartcard number" : needsMeter ? "Meter number" : "08012345678"}
                      inputMode={needsPhone ? "tel" : "numeric"}
                      className={`w-full rounded-md border px-3 py-2 text-sm ${networkWarning ? "border-destructive" : "border-border"}`}
                    />
                    {networkWarning && <p className="mt-1 text-xs text-destructive">{networkWarning}</p>}
                    {!networkWarning && needsPhone && deliveryPhone.length >= 4 && (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {detected ? `Detected network: ${detected}` : "Network not recognized from this prefix. You can still proceed"}
                      </p>
                    )}
                  </div>

                  {needsMeter && (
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
                    </div>
                  )}

                  {check.type === "airtime" && (
                    <div>
                      <label className="mb-1 block text-sm font-medium text-secondary-text">Network</label>
                      <div className="grid grid-cols-4 gap-1.5">
                        {NETWORKS.map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => setAirtimeNetwork(n)}
                            className={`rounded-md border py-1.5 text-xs font-medium ${(airtimeNetwork ?? detected) === n ? "border-primary bg-primary/10 text-primary" : "border-border text-secondary-text"}`}
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">We picked {airtimeNetwork ?? detected ?? "MTN"} from the number. Change it if that is not right.</p>
                    </div>
                  )}

                  {verifying && <p className="text-xs text-muted-foreground">Verifying details…</p>}
                  {verification?.available && verification.verified && (
                    <div className="rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-100">
                      <p className="font-semibold">{verification.name}</p>
                      {verification.address && <p className="mt-0.5 text-xs">{verification.address}</p>}
                    </div>
                  )}
                  {verification?.available && verification.verified === false && verification.message && (
                    <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">{verification.message}</div>
                  )}

                  <div className="rounded-md border border-border p-3 text-sm">
                    <p className="font-medium text-secondary-text">You are about to redeem</p>
                    <p className="mt-1 text-muted-foreground">
                      {check.typeLabel} {check.planLabel ? `(${check.planLabel})` : ""} {check.amountLabel}
                      {check.quantity && check.quantity > 1 ? ` x ${check.quantity}` : ""}
                      {needsPhone ? ` for ${normalizeNgPhone(deliveryPhone)}` : ""}
                      {(needsSmartcard || needsMeter) && verification?.verified ? ` for ${verification.name}` : (needsSmartcard || needsMeter) ? ` for ${deliveryPhone}` : ""}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={redeem}
                    disabled={redeeming || !deliveryPhone}
                    className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
                  >
                    {redeeming ? "Redeeming..." : "Confirm and redeem"}
                  </button>
                  {networkWarning && <p className="text-center text-xs text-muted-foreground">You can change the number above, or continue if you are sure. Ported numbers can look like the wrong network.</p>}
                </div>
              )}

              {!needsPhone && !needsSmartcard && !needsMeter && (
                <div className="mt-4 space-y-3">
                  <p className="text-sm text-muted-foreground">
                    {check.type === "wallet_fund" ? "The gift amount will be added straight to your wallet." : "The PINs will be shown here and saved in your history."}
                  </p>
                  <button type="button" onClick={redeem} disabled={redeeming} className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
                    {redeeming ? "Redeeming..." : "Confirm and redeem"}
                  </button>
                </div>
              )}
            </div>
          )}

          {check && !check.found && (
            <button type="button" onClick={() => { setCheck(null); setError(null) }} className="mt-4 w-full rounded-md border border-border py-2 text-sm font-medium">
              Try another code
            </button>
          )}
        </>
      )}

      {!user && (
        <p className="mt-6 text-center text-xs text-muted-foreground">Gifts can only be redeemed by a signed-in ZamoraxPay account. Your sign-in details stay private.</p>
      )}
    </div>
  )
}

export default function RedeemGiftPage() {
  return (
    <Suspense fallback={<div className="container max-w-md py-10 text-sm text-muted-foreground">Loading…</div>}>
      <RedeemInner />
    </Suspense>
  )
}
