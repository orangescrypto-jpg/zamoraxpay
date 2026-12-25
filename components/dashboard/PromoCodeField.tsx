// components/dashboard/PromoCodeField.tsx
"use client"
// RETENTION FEATURE — checkout promo-code entry. Admins create codes at
// /admin/promo-codes; customers type them here and see the exact saving
// before they confirm. Validation is read-only (/api/promo-codes/validate)
// — the server re-validates at purchase time inside purchaseFlow, so a
// code that expires between preview and payment simply applies no
// discount instead of breaking the purchase.
// Removing this component + the ~10 integration lines on each service
// page + the server plumbing removes the feature entirely.

import { useEffect, useRef, useState } from "react"
import { BadgePercent, CheckCircle2, XCircle } from "lucide-react"
import { createClient } from "@/src/services/providers/supabase/client"

export interface ValidatedPromo {
  code: string
  promoCodeId: string
  discountKobo: number
  discountLabel: string
}

interface PromoCodeFieldProps {
  serviceType: string
  /** Current purchase amount in kobo (price before discount). Re-validation resets when this changes. */
  amountKobo: number | null
  code: string
  onCodeChange: (code: string) => void
  onValidated: (promo: ValidatedPromo | null) => void
  disabled?: boolean
}

export function PromoCodeField({ serviceType, amountKobo, code, onCodeChange, onValidated, disabled }: PromoCodeFieldProps) {
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [applied, setApplied] = useState<ValidatedPromo | null>(null)
  const lastValidatedAmountRef = useRef<number | null>(null)

  // The discount depends on the purchase amount, so a previously
  // validated code goes stale when the customer changes amount/plan.
  useEffect(() => {
    if (applied && lastValidatedAmountRef.current !== null && amountKobo !== null && amountKobo !== lastValidatedAmountRef.current) {
      setApplied(null)
      setError(null)
      lastValidatedAmountRef.current = null
      onValidated(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amountKobo])

  async function apply() {
    const trimmed = code.trim().toUpperCase()
    if (!trimmed || checking) return
    setChecking(true)
    setError(null)
    try {
      const supabase = createClient()
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.access_token) throw new Error("Your session has expired. Sign in again to continue.")

      const res = await fetch("/api/promo-codes/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ code: trimmed, serviceType, amountKobo: amountKobo ?? 0 }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? "Could not check this promo code.")

      if (data.valid && data.promoCodeId && data.discountKobo > 0) {
        const promo: ValidatedPromo = {
          code: trimmed,
          promoCodeId: data.promoCodeId,
          discountKobo: data.discountKobo,
          discountLabel: data.discountLabel ?? "discount",
        }
        setApplied(promo)
        lastValidatedAmountRef.current = amountKobo
        onValidated(promo)
      } else {
        setApplied(null)
        onValidated(null)
        setError(data.message ?? "This promo code doesn't apply to this purchase.")
      }
    } catch (err) {
      setApplied(null)
      onValidated(null)
      setError(err instanceof Error ? err.message : "Could not check this promo code.")
    } finally {
      setChecking(false)
    }
  }

  function clearPromo() {
    onCodeChange("")
    setApplied(null)
    setError(null)
    lastValidatedAmountRef.current = null
    onValidated(null)
  }

  if (applied) {
    return (
      <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 dark:border-emerald-900/60 dark:bg-emerald-950/40">
        <div className="flex items-center justify-between gap-2">
          <p className="flex items-center gap-1.5 text-sm font-medium text-emerald-800 dark:text-emerald-200">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {applied.code} applied — {applied.discountLabel}
          </p>
          <button type="button" onClick={clearPromo} className="text-xs font-semibold text-emerald-700 underline dark:text-emerald-300">
            Remove
          </button>
        </div>
        <p className="mt-1 text-xs text-emerald-700 dark:text-emerald-300">
          You save ₦{(applied.discountKobo / 100).toLocaleString()} on this purchase. The saving is applied when you pay.
        </p>
      </div>
    )
  }

  return (
    <div>
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <BadgePercent className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            value={code}
            onChange={(e) => onCodeChange(e.target.value.toUpperCase())}
            placeholder="Promo code (optional)"
            aria-label="Promo code"
            maxLength={24}
            disabled={disabled}
            className="h-10 w-full rounded-xl border border-border bg-card pl-9 pr-3 text-sm uppercase tracking-wide placeholder:normal-case placeholder:tracking-normal outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
          />
        </div>
        <button
          type="button"
          onClick={() => void apply()}
          disabled={disabled || checking || !code.trim()}
          className="h-10 shrink-0 rounded-xl border border-border bg-card px-3.5 text-sm font-semibold text-secondary transition hover:border-primary/40 hover:text-primary disabled:opacity-50"
        >
          {checking ? "Checking…" : "Apply"}
        </button>
      </div>
      {error && (
        <p className="mt-1.5 flex items-start gap-1.5 text-xs text-destructive" role="alert">
          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {error}
        </p>
      )}
    </div>
  )
}
