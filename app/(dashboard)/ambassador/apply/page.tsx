// app/(dashboard)/ambassador/apply/page.tsx
// Ambassador Program application form (v1 spec):
//   1. Full name (prefilled from the profile, editable)
//   2. Phone number (prefilled, editable)
//   3. Why do you want to become an Ambassador? (required, min 30 chars)
//   4. How do you plan to promote ZamoraxPay? (multi-select + Other)
//   5. Primary platform/handle (optional)
//   6. Estimated audience/reach size (range select)
//   7. Referred users before? (yes/no)
//   8. Payout bank account (NUBAN-validated; one-tap prefill from the
//      funding sources the withdrawal flow already trusts)
//   9. Social media handles (each optional)
//  10. Agreement checkbox with the exact inline sentences (no link)
//
// Status handling: approved users are sent straight to the dashboard;
// pending/suspended see a status card; REJECTED applicants see the
// reason and can re-apply immediately (the backend overwrites the
// rejected row).

"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { Clock3, XCircle, Loader2 } from "lucide-react"
import { createClient } from "@/src/services/providers/supabase/client"
import { useAuth } from "@/hooks/useAuth"
import { NIGERIAN_BANKS } from "@/constants/nigerianBanks"
import {
  AMBASSADOR_PROMOTION_METHODS,
  AMBASSADOR_AUDIENCE_RANGES,
  AMBASSADOR_AGREEMENT_TEXT,
} from "@/constants/ambassador"

interface AmbassadorPayload {
  programEnabled: boolean
  status: "none" | "pending" | "approved" | "rejected" | "suspended"
  rejectionReason: string | null
  appliedAt: string | null
  profile: { fullName: string | null; phone: string | null }
}

export default function AmbassadorApplyPage() {
  const router = useRouter()
  const { isAuthenticated, loading: authLoading } = useAuth()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [payload, setPayload] = useState<AmbassadorPayload | null>(null)
  const [programEnabled, setProgramEnabled] = useState(true)

  // Form state
  const [fullName, setFullName] = useState("")
  const [phone, setPhone] = useState("")
  const [motivation, setMotivation] = useState("")
  const [methods, setMethods] = useState<string[]>([])
  const [promotionOther, setPromotionOther] = useState("")
  const [primaryHandle, setPrimaryHandle] = useState("")
  const [audienceRange, setAudienceRange] = useState("")
  const [referredBefore, setReferredBefore] = useState<boolean | null>(null)
  const [bankName, setBankName] = useState("")
  const [accountNumber, setAccountNumber] = useState("")
  const [accountName, setAccountName] = useState("")
  const [instagram, setInstagram] = useState("")
  const [twitter, setTwitter] = useState("")
  const [tiktok, setTiktok] = useState("")
  const [facebook, setFacebook] = useState("")
  const [agreed, setAgreed] = useState(false)

  const [submitting, setSubmitting] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)

  useEffect(() => {
    if (!authLoading && !isAuthenticated) {
      router.replace("/login?redirect=/ambassador/apply")
    }
  }, [authLoading, isAuthenticated, router])

  async function getAuthHeader() {
    const supabase = createClient()
    const {
      data: { session },
    } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  async function load() {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await fetch("/api/ambassador", { headers: await getAuthHeader() })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? "Could not load your application status")
      setPayload(data)
      setProgramEnabled(Boolean(data.programEnabled))
      if (data.profile?.fullName) setFullName(data.profile.fullName)
      if (data.profile?.phone) setPhone(data.profile.phone)
      // A rejected applicant re-applying sees their previous answers prefilled
      // so they only need to tweak and resubmit.
      if (data.status === "rejected" && data.application) {
        const a = data.application
        if (a.motivation) setMotivation(a.motivation)
        if (Array.isArray(a.promotionMethods)) setMethods(a.promotionMethods)
        if (a.promotionOther) setPromotionOther(a.promotionOther)
        if (a.primaryHandle) setPrimaryHandle(a.primaryHandle)
        if (a.audienceRange) setAudienceRange(a.audienceRange)
        if (typeof a.referredBefore === "boolean") setReferredBefore(a.referredBefore)
        if (a.payoutBank) {
          if (a.payoutBank.bankName) setBankName(a.payoutBank.bankName)
          if (a.payoutBank.accountNumber) setAccountNumber(a.payoutBank.accountNumber)
          if (a.payoutBank.accountName) setAccountName(a.payoutBank.accountName)
        }
        if (a.socialHandles) {
          if (a.socialHandles.instagram) setInstagram(a.socialHandles.instagram)
          if (a.socialHandles.twitter) setTwitter(a.socialHandles.twitter)
          if (a.socialHandles.tiktok) setTiktok(a.socialHandles.tiktok)
          if (a.socialHandles.facebook) setFacebook(a.socialHandles.facebook)
        }
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load your application status")
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!authLoading && isAuthenticated) load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, isAuthenticated])

  // Approved ambassadors belong on the dashboard.
  useEffect(() => {
    if (payload?.status === "approved") router.replace("/ambassador/dashboard")
  }, [payload?.status, router])

  async function prefillFromFundingSources() {
    try {
      const res = await fetch("/api/wallet/funding-sources", { headers: await getAuthHeader() })
      const data = await res.json()
      const source = data.sources?.[0]
      if (source) {
        if (source.bank_name) setBankName(source.bank_name)
        setAccountNumber(source.account_number ?? "")
        if (source.account_name) setAccountName(source.account_name)
      } else {
        setResult({ success: false, message: "No verified funding accounts found yet. Fill the fields manually." })
      }
    } catch {
      setResult({ success: false, message: "Could not load your funding accounts. Fill the fields manually." })
    }
  }

  function toggleMethod(value: string) {
    setMethods((prev) => (prev.includes(value) ? prev.filter((m) => m !== value) : [...prev, value]))
  }

  const status = payload?.status ?? "none"
  const showForm = status === "none" || status === "rejected"

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setResult(null)

    if (referredBefore === null) {
      setResult({ success: false, message: "Please answer whether you have referred users to ZamoraxPay before" })
      return
    }
    if (!agreed) {
      setResult({ success: false, message: "Please tick the agreement to submit your application" })
      return
    }

    setSubmitting(true)
    try {
      const res = await fetch("/api/ambassador/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(await getAuthHeader()) },
        body: JSON.stringify({
          fullName,
          phone,
          motivation,
          promotionMethods: methods,
          promotionOther: promotionOther || null,
          primaryHandle: primaryHandle || null,
          audienceRange,
          referredBefore,
          payoutBank: { bankName, accountNumber, accountName },
          socialHandles: { instagram: instagram || null, twitter: twitter || null, tiktok: tiktok || null, facebook: facebook || null },
          agreed: true,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok && data.success) {
        setResult({ success: true, message: data.message ?? "Application submitted" })
        await load()
      } else {
        setResult({ success: false, message: data.message ?? data.error ?? "Could not submit your application" })
      }
    } catch {
      setResult({ success: false, message: "Could not submit your application. Check your connection and try again." })
    } finally {
      setSubmitting(false)
    }
  }

  if (authLoading || loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    )
  }

  // Approved: the effect above is already navigating to the dashboard.
  if (status === "approved") {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <h1 className="text-2xl font-bold text-primary">Become a ZamoraxPay Ambassador</h1>
      <p className="mt-1 text-sm text-secondary">
        Ambassadors earn a commission on every purchase their referrals make, monthly volume bonuses, and can
        withdraw those earnings as real cash.
      </p>

      {loadError && (
        <div role="alert" className="mt-4 rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          {loadError}{" "}
          <button type="button" onClick={load} className="font-semibold underline">
            Try again
          </button>
        </div>
      )}

      {!programEnabled && (
        <div className="mt-4 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-100">
          The Ambassador Program is not accepting applications right now. Please check back later.
        </div>
      )}

      {status === "pending" && (
        <div className="mt-6 rounded-2xl border border-border bg-card p-5 shadow-sm">
          <div className="flex items-center gap-3">
            <Clock3 className="h-5 w-5 text-accent" />
            <div>
              <p className="text-sm font-semibold text-secondary">Application under review</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                We received your application{payload?.appliedAt ? ` on ${payload.appliedAt.slice(0, 10)}` : ""}. We&apos;ll
                review it and let you know.
              </p>
            </div>
          </div>
        </div>
      )}

      {status === "suspended" && (
        <div className="mt-6 rounded-2xl border border-destructive/30 bg-destructive/5 p-5 shadow-sm">
          <div className="flex items-center gap-3">
            <XCircle className="h-5 w-5 text-destructive" />
            <div>
              <p className="text-sm font-semibold text-secondary">Ambassador access suspended</p>
              <p className="mt-0.5 text-xs text-muted-foreground">Contact support if you believe this is a mistake.</p>
            </div>
          </div>
        </div>
      )}

      {status === "rejected" && (
        <div className="mt-6 rounded-2xl border border-destructive/30 bg-destructive/5 p-5 shadow-sm">
          <div className="flex items-start gap-3">
            <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
            <div>
              <p className="text-sm font-semibold text-secondary">Your previous application was declined</p>
              {payload?.rejectionReason && <p className="mt-1 text-xs text-muted-foreground">Reason: {payload.rejectionReason}</p>}
              <p className="mt-1 text-xs text-muted-foreground">You can apply again at any time. Your previous answers are prefilled below.</p>
            </div>
          </div>
        </div>
      )}

      {programEnabled && showForm && (
        <form onSubmit={handleSubmit} className="mt-6 space-y-5">
          {result && (
            <div
              role="alert"
              className={`rounded-xl p-3 text-sm ${
                result.success
                  ? "border border-accent/30 bg-accent/10 text-accent"
                  : "border border-destructive/30 bg-destructive/5 text-destructive"
              }`}
            >
              {result.message}
            </div>
          )}

          <div className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-sm">
            <h2 className="text-sm font-semibold text-secondary">About you</h2>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">Full name</label>
                <input
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full rounded-md border border-border px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">Phone number</label>
                <input
                  required
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  className="w-full rounded-md border border-border px-3 py-2 text-sm"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-sm font-medium text-secondary">
                Why do you want to become a ZamoraxPay Ambassador?
              </label>
              <textarea
                required
                rows={4}
                value={motivation}
                onChange={(e) => setMotivation(e.target.value)}
                placeholder="Tell us what makes you a good fit"
                className="w-full rounded-md border border-border px-3 py-2 text-sm"
              />
              <p className={`mt-1 text-xs ${motivation.trim().length >= 30 ? "text-muted-foreground" : "text-destructive"}`}>
                {motivation.trim().length}/30 characters minimum
              </p>
            </div>

            <div>
              <label className="mb-2 block text-sm font-medium text-secondary">How do you plan to promote ZamoraxPay?</label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {AMBASSADOR_PROMOTION_METHODS.map((m) => (
                  <label key={m.value} className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-secondary">
                    <input
                      type="checkbox"
                      checked={methods.includes(m.value)}
                      onChange={() => toggleMethod(m.value)}
                      className="h-4 w-4"
                    />
                    {m.label}
                  </label>
                ))}
              </div>
              {methods.includes("other") && (
                <input
                  value={promotionOther}
                  onChange={(e) => setPromotionOther(e.target.value)}
                  placeholder="Describe your other promotion method"
                  className="mt-2 w-full rounded-md border border-border px-3 py-2 text-sm"
                />
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">
                  Primary platform/handle <span className="font-normal text-muted-foreground">(optional)</span>
                </label>
                <input
                  value={primaryHandle}
                  onChange={(e) => setPrimaryHandle(e.target.value)}
                  placeholder="@handle or channel link"
                  className="w-full rounded-md border border-border px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">Estimated audience/reach size</label>
                <select
                  required
                  value={audienceRange}
                  onChange={(e) => setAudienceRange(e.target.value)}
                  className="w-full rounded-md border border-border px-3 py-2 text-sm"
                >
                  <option value="">Select a range</option>
                  {AMBASSADOR_AUDIENCE_RANGES.map((r) => (
                    <option key={r} value={r}>
                      {r === "<500" ? "Under 500" : r === "500-2k" ? "500 to 2k" : r === "2k-10k" ? "2k to 10k" : "10k+"}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="mb-2 block text-sm font-medium text-secondary">Have you referred users to ZamoraxPay before?</label>
              <div className="flex gap-3">
                <label className="flex items-center gap-2 rounded-md border border-border px-4 py-2 text-sm text-secondary">
                  <input type="radio" name="referredBefore" checked={referredBefore === true} onChange={() => setReferredBefore(true)} className="h-4 w-4" />
                  Yes
                </label>
                <label className="flex items-center gap-2 rounded-md border border-border px-4 py-2 text-sm text-secondary">
                  <input type="radio" name="referredBefore" checked={referredBefore === false} onChange={() => setReferredBefore(false)} className="h-4 w-4" />
                  No
                </label>
              </div>
            </div>
          </div>

          <div className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-sm">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-secondary">Payout bank account</h2>
              <button type="button" onClick={prefillFromFundingSources} className="text-xs font-semibold text-primary hover:underline">
                Use a verified account
              </button>
            </div>
            <p className="text-xs text-muted-foreground">
              Withdrawals go to accounts you have funded your wallet from. Tapping &quot;Use a verified account&quot; prefills one of
              them; you can also type the details and verify ownership later.
            </p>

            <div>
              <label className="mb-1 block text-sm font-medium text-secondary">Bank</label>
              <select
                required
                value={bankName}
                onChange={(e) => setBankName(e.target.value)}
                className="w-full rounded-md border border-border px-3 py-2 text-sm"
              >
                <option value="">Select your bank</option>
                {NIGERIAN_BANKS.map((b) => (
                  <option key={b.code} value={b.name}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">Account number</label>
                <input
                  required
                  inputMode="numeric"
                  maxLength={10}
                  value={accountNumber}
                  onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, "").slice(0, 10))}
                  placeholder="10-digit NUBAN"
                  className="w-full rounded-md border border-border px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">Account name</label>
                <input
                  required
                  value={accountName}
                  onChange={(e) => setAccountName(e.target.value)}
                  className="w-full rounded-md border border-border px-3 py-2 text-sm"
                />
              </div>
            </div>
          </div>

          <div className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-sm">
            <h2 className="text-sm font-semibold text-secondary">
              Social media handles <span className="font-normal text-muted-foreground">(leave blank if not applicable)</span>
            </h2>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">Instagram</label>
                <input value={instagram} onChange={(e) => setInstagram(e.target.value)} placeholder="@handle" className="w-full rounded-md border border-border px-3 py-2 text-sm" />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">Twitter/X</label>
                <input value={twitter} onChange={(e) => setTwitter(e.target.value)} placeholder="@handle" className="w-full rounded-md border border-border px-3 py-2 text-sm" />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">TikTok</label>
                <input value={tiktok} onChange={(e) => setTiktok(e.target.value)} placeholder="@handle" className="w-full rounded-md border border-border px-3 py-2 text-sm" />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-secondary">Facebook</label>
                <input value={facebook} onChange={(e) => setFacebook(e.target.value)} placeholder="Profile or page link" className="w-full rounded-md border border-border px-3 py-2 text-sm" />
              </div>
            </div>
          </div>

          <div className="rounded-2xl border border-border bg-card p-5 shadow-sm">
            <label className="flex items-start gap-3 text-sm text-secondary">
              <input
                type="checkbox"
                checked={agreed}
                onChange={(e) => setAgreed(e.target.checked)}
                className="mt-1 h-4 w-4 shrink-0"
              />
              <span>{AMBASSADOR_AGREEMENT_TEXT}</span>
            </label>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-xl bg-primary py-3 text-sm font-semibold text-primary-foreground disabled:opacity-50"
          >
            {submitting ? "Submitting..." : status === "rejected" ? "Re-apply" : "Submit application"}
          </button>
        </form>
      )}

      <p className="mt-6 text-center text-xs text-muted-foreground">
        Questions? Your referral earnings keep working as normal either way.{" "}
        <Link href="/referrals" className="font-semibold text-primary hover:underline">
          See the referral program
        </Link>
      </p>
    </div>
  )
}
