// app/(auth)/signup/page.tsx
"use client"

import { useEffect, useMemo, useState } from "react"
import { getStoredReferralCode } from "@/components/shared/ReferralCapture"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Eye, EyeOff } from "lucide-react"
import { AuthService } from "@/src/services/auth"
import { normalizeNgPhone } from "@/lib/phoneNormalize"
import { PasswordStrengthMeter } from "@/components/ui/password-strength-meter"
import { TurnstileWidget } from "@/components/ui/turnstile-widget"

// Password strength scoring now lives in the shared
// PasswordStrengthMeter component (components/ui/password-strength-meter.tsx)
// so signup and password-reset render the identical meter.

// Coarse, non-identifying device signal for duplicate-signup detection
// (see app/api/auth/signup/route.ts). A random id is generated once and
// persisted in localStorage, so the SAME browser/device sends the same
// hash on a later signup attempt from the same place, but nothing here
// identifies a specific person. Never blocks anything on its own — see
// the signup route and admin/users list.
function getDeviceHash(): string | undefined {
  if (typeof window === "undefined") return undefined
  try {
    const key = "zpay_device_id"
    let deviceId = window.localStorage.getItem(key)
    if (!deviceId) {
      deviceId = (crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)) + Date.now().toString(36)
      window.localStorage.setItem(key, deviceId)
    }
    return `${deviceId}:${navigator.userAgent.slice(0, 80)}`
  } catch {
    // localStorage can throw in private-browsing modes on some browsers;
    // a missing device hash just means this signal is skipped for them.
    return undefined
  }
}

export default function SignupPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const [fullName, setFullName] = useState("")
  const [phone, setPhone] = useState("")
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const [referralCode, setReferralCode] = useState("")
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [acceptedTerms, setAcceptedTerms] = useState(false)
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null)
  const [turnstileResetSignal, setTurnstileResetSignal] = useState(0)
  // undefined = still loading from /api/signup-config; null = fetch failed
  // or no key configured anywhere (admin Settings or env fallback).
  const [turnstileSiteKey, setTurnstileSiteKey] = useState<string | null | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [confirmationNotice, setConfirmationNotice] = useState(false)

  // Pre-fill from a referral link, e.g. /signup?ref=ZPAB12CD. The
  // field stays editable so the person can still type their own code
  // (or clear one that got there by mistake). If the URL has no code,
  // fall back to the code ReferralCapture saved locally when the
  // visitor FIRST landed on the site (they often sign up days later
  // from another page, and the live query param is long gone).
  useEffect(() => {
    const ref = searchParams.get("ref")
    if (ref) {
      setReferralCode(ref.toUpperCase())
      return
    }
    const stored = getStoredReferralCode()
    if (stored) setReferralCode(stored.toUpperCase())
  }, [searchParams])

  // Fetch the Turnstile SITE key at request time (admin-set value in D1,
  // falling back to NEXT_PUBLIC_TURNSTILE_SITE_KEY) instead of relying on
  // it having been inlined into the client bundle at `next build` time —
  // see components/ui/turnstile-widget.tsx and app/api/signup-config/route.ts
  // for why that previously left the widget (and submit button) silently
  // stuck for anyone whose build environment didn't have the var set.
  useEffect(() => {
    let cancelled = false
    fetch("/api/signup-config")
      .then((res) => res.json())
      .then((data) => {
        if (!cancelled) setTurnstileSiteKey(data.turnstileSiteKey ?? null)
      })
      .catch(() => {
        if (!cancelled) setTurnstileSiteKey(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // UX FIX (audit: signup weaknesses) — inline, live validation so
  // errors surface while typing instead of only after a submit:
  // normalized phone, email shape, password strength meter, match
  // check, and a terms checkbox.
  const normalizedPhone = useMemo(() => normalizeNgPhone(phone), [phone])
  const phoneValid = normalizedPhone.length === 11
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
  const passwordsMatch = password.length > 0 && password === confirmPassword

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)

    // Prefer the normalized phone: "+234 801 234 5678" and
    // "2348012345678" submit as "08012345678", same as the purchase
    // forms' normalizeNgPhone — prevents "phone already registered"
    // surprises from format-only differences.
    if (password !== confirmPassword) {
      setError("Passwords do not match")
      return
    }
    if (!phoneValid) {
      setError("Enter a valid 11-digit Nigerian phone number.")
      return
    }
    if (!acceptedTerms) {
      setError("Please accept the Terms of Service and Privacy Policy to continue.")
      return
    }
    if (!turnstileToken) {
      setError("Please complete the human verification check below.")
      return
    }

    setLoading(true)
    try {
      const trimmedReferral = referralCode.trim().toUpperCase()
      const { requiresEmailConfirmation } = await AuthService.register({
        email: email.trim().toLowerCase(),
        phone: normalizedPhone,
        password,
        fullName: fullName.trim(),
        ...(trimmedReferral ? { referredByCode: trimmedReferral } : {}),
        deviceHash: getDeviceHash(),
        turnstileToken,
      })

      if (requiresEmailConfirmation) {
        // Supabase's "Confirm email" project setting is ON — the user
        // must click the link Supabase emailed them before they can log
        // in. There is nothing else for this app to do here.
        setConfirmationNotice(true)
      } else {
        // Same redirect contract as the login page (e.g. a gift share link
        // that asked the visitor to sign up first). Only app-relative paths
        // are honored - never an off-site or protocol-relative target.
        const requested = searchParams.get("redirect")
        router.refresh()
        router.push(requested && requested.startsWith("/") && !requested.startsWith("//") ? requested : "/dashboard")
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Signup failed")
      // Turnstile tokens are single-use — clear it so the widget resets
      // and the person gets a fresh token before retrying.
      setTurnstileToken(null)
      setTurnstileResetSignal((n) => n + 1)
    } finally {
      setLoading(false)
    }
  }

  // Confirmation-wall state for the resend button (60s cooldown so the
  // Supabase rate limit isn't hammered by double-clicks).
  const [resendState, setResendState] = useState<"idle" | "sending" | "sent" | "error">("idle")
  const [resendCooldown, setResendCooldown] = useState(0)

  useEffect(() => {
    if (resendCooldown <= 0) return
    const timer = setTimeout(() => setResendCooldown((n) => n - 1), 1000)
    return () => clearTimeout(timer)
  }, [resendCooldown])

  async function handleResendConfirmation() {
    setResendState("sending")
    try {
      const res = await fetch("/api/auth/resend-confirmation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Failed to resend")
      setResendState("sent")
      setResendCooldown(60)
    } catch {
      setResendState("error")
      setResendCooldown(60)
    }
  }

  if (confirmationNotice) {
    return (
      <div className="container flex min-h-[70vh] items-center justify-center py-12">
        <div className="w-full max-w-sm text-center">
          <h1 className="mb-2 text-2xl font-heading font-bold text-secondary dark:text-foreground">Check your email</h1>
          <p className="text-sm text-muted-foreground">
            We&apos;ve sent a confirmation link to <strong>{email}</strong>. Click it to activate your account, then
            come back and log in.
          </p>
          <div className="mt-5">
            <button
              type="button"
              onClick={handleResendConfirmation}
              disabled={resendState === "sending" || resendCooldown > 0}
              className="rounded-md border border-border px-4 py-2 text-sm font-medium text-primary disabled:opacity-60"
            >
              {resendState === "sending"
                ? "Sending..."
                : resendCooldown > 0
                  ? `Resend available in ${resendCooldown}s`
                  : "Didn't get it? Resend email"}
            </button>
            {resendState === "sent" && (
              <p className="mt-2 text-xs text-muted-foreground" role="status">
                Sent. If it still doesn&apos;t arrive, check your spam folder.
              </p>
            )}
            {resendState === "error" && (
              <p className="mt-2 text-xs text-destructive" role="alert">
                Couldn&apos;t resend just now. Please wait a minute and try again.
              </p>
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="container flex min-h-[70vh] items-center justify-center py-12">
      <div className="w-full max-w-sm">
        <h1 className="mb-1 text-2xl font-heading font-bold text-secondary dark:text-foreground">Create your account</h1>
        <p className="mb-6 text-sm text-muted-foreground">Takes less than a minute.</p>

        {error && (
          <p className="mb-4 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive" role="alert">
            {error}
          </p>
        )}

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div>
            <label htmlFor="signup-name" className="mb-1 block text-sm font-medium text-secondary dark:text-foreground">Full name</label>
            <input
              id="signup-name"
              required
              autoComplete="name"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground"
            />
          </div>
          <div>
            <label htmlFor="signup-email" className="mb-1 block text-sm font-medium text-secondary dark:text-foreground">Email</label>
            <input
              id="signup-email"
              required
              type="email"
              inputMode="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={email.length > 0 && !emailValid}
              aria-describedby={email.length > 0 && !emailValid ? "signup-email-error" : undefined}
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground"
            />
            {email.length > 0 && !emailValid && (
              <p id="signup-email-error" className="mt-1 text-xs text-destructive">Enter a valid email address.</p>
            )}
          </div>
          <div>
            <label htmlFor="signup-phone" className="mb-1 block text-sm font-medium text-secondary dark:text-foreground">Phone number</label>
            <input
              id="signup-phone"
              required
              type="tel"
              inputMode="numeric"
              autoComplete="tel"
              value={phone}
              onChange={(e) => setPhone(normalizeNgPhone(e.target.value))}
              placeholder="08012345678"
              aria-invalid={phone.length > 0 && !phoneValid}
              aria-describedby={phone.length > 0 && !phoneValid ? "signup-phone-error" : undefined}
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground"
            />
            {phone.length > 0 && !phoneValid && (
              <p id="signup-phone-error" className="mt-1 text-xs text-destructive">
                Enter your 11-digit Nigerian number starting with 0.
              </p>
            )}
            {phone.length > 0 && phoneValid && normalizedPhone !== phone && (
              <p className="mt-1 text-xs text-muted-foreground">Saved as {normalizedPhone}.</p>
            )}
          </div>
          <div>
            <label htmlFor="signup-password" className="mb-1 block text-sm font-medium text-secondary dark:text-foreground">Password</label>
            <div className="relative">
              <input
                id="signup-password"
                required
                type={showPassword ? "text" : "password"}
                minLength={8}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-describedby="signup-password-strength"
                className="w-full rounded-md border border-border bg-background px-3 py-2 pr-10 text-sm text-foreground"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                aria-label={showPassword ? "Hide password" : "Show password"}
              >
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
            {password.length > 0 && (
              <div className="mt-2">
                <PasswordStrengthMeter password={password} id="signup-password-strength" />
              </div>
            )}
          </div>
          <div>
            <label htmlFor="signup-confirm-password" className="mb-1 block text-sm font-medium text-secondary dark:text-foreground">Confirm password</label>
            <div className="relative">
              <input
                id="signup-confirm-password"
                required
                type={showConfirmPassword ? "text" : "password"}
                minLength={8}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                aria-invalid={confirmPassword.length > 0 && !passwordsMatch}
                className="w-full rounded-md border border-border bg-background px-3 py-2 pr-10 text-sm text-foreground"
              />
              <button
                type="button"
                onClick={() => setShowConfirmPassword((v) => !v)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                aria-label={showConfirmPassword ? "Hide password" : "Show password"}
              >
                {showConfirmPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
            {confirmPassword.length > 0 && !passwordsMatch && (
              <p className="mt-1 text-xs text-destructive">Passwords do not match.</p>
            )}
          </div>
          <div>
            <label htmlFor="signup-referral" className="mb-1 block text-sm font-medium text-secondary dark:text-foreground">
              Referral code <span className="font-normal text-muted-foreground">(optional)</span>
            </label>
            <input
              id="signup-referral"
              autoComplete="off"
              autoCapitalize="characters"
              value={referralCode}
              onChange={(e) => setReferralCode(e.target.value.toUpperCase())}
              placeholder="e.g. ZPAB12CD"
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm uppercase text-foreground placeholder:normal-case placeholder:text-muted-foreground"
            />
          </div>
          <div>
            <label className="flex items-start gap-2 text-xs leading-5 text-muted-foreground">
              <input
                type="checkbox"
                checked={acceptedTerms}
                onChange={(e) => setAcceptedTerms(e.target.checked)}
                className="mt-0.5"
                aria-required
              />
              <span>
                I agree to the{" "}
                <Link href="/terms" className="font-medium text-primary underline underline-offset-2">Terms of Service</Link>{" "}
                and{" "}
                <Link href="/privacy-policy" className="font-medium text-primary underline underline-offset-2">Privacy Policy</Link>.
              </span>
            </label>
          </div>
          <TurnstileWidget
            onVerify={(token) => setTurnstileToken(token)}
            onExpire={() => setTurnstileToken(null)}
            onError={() => setTurnstileToken(null)}
            resetSignal={turnstileResetSignal}
            siteKey={turnstileSiteKey}
          />
          <button
            type="submit"
            disabled={loading || !acceptedTerms || !turnstileToken}
            className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {loading
              ? "Creating account..."
              : turnstileSiteKey === undefined
                ? "Loading..."
                : "Create account"}
          </button>
        </form>
        <p className="mt-4 text-center text-sm text-muted-foreground">
          Already have an account?{" "}
          <Link href="/login" className="text-primary hover:underline">Log in</Link>
        </p>
      </div>
    </div>
  )
}
