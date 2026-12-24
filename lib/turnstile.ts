// lib/turnstile.ts
// Server-side verification for Cloudflare Turnstile (the CAPTCHA shown on
// signup — see app/(auth)/signup/page.tsx and app/api/auth/signup/route.ts).
//
// Turnstile, not reCAPTCHA/hCaptcha, because this app already runs on
// Cloudflare (D1 + Workers/Pages): it's free, needs no separate account,
// and usually passes real users invisibly without a puzzle.
//
// Setup (preferred - no redeploy needed, works around NEXT_PUBLIC_* only
// being readable by the client bundle if it was set at `next build` time):
//   Admin -> Settings -> Turnstile. Site key is a normal editable setting;
//   secret key is write-only, set via /api/admin/turnstile-secret-key
//   (same pattern as Cron Secret) - see src/services/siteSettings.ts.
//
// Env-var setup (fallback, used only where the D1 value is empty - e.g.
// before anyone has saved a secret in the admin UI yet):
//   1. Create a widget for this site's domain(s) in the Cloudflare dashboard.
//   2. Put the SITE key in NEXT_PUBLIC_TURNSTILE_SITE_KEY.
//   3. Put the SECRET key in TURNSTILE_SECRET_KEY.
//
// This is a hard gate, unlike the "best-effort" fraud signals in the
// signup route (IP/device duplicate, sequential phone/email pattern):
// those only flag an account for admin review after it's created. A
// missing or invalid Turnstile token REJECTS the signup outright, before
// any Supabase user or D1 row is created, because that's what actually
// stops a script from calling the API directly instead of using the form.

import { getTurnstileSecretKey } from "@/src/services/siteSettings"

interface TurnstileVerifyResult {
  success: boolean
  errorCodes?: string[]
}

export async function verifyTurnstileToken(
  token: string | undefined | null,
  remoteIp?: string | null,
  nativeDB?: any,
): Promise<TurnstileVerifyResult> {
  // D1 (admin-set) value wins when present; otherwise fall back to the env
  // var so existing deploys that already set TURNSTILE_SECRET_KEY keep
  // working unchanged.
  const secret = (await getTurnstileSecretKey(nativeDB).catch(() => null)) ?? process.env.TURNSTILE_SECRET_KEY

  // If no secret is configured, fail CLOSED in production (don't silently
  // let every signup through just because an env var was never set) but
  // fail OPEN in local/dev so the signup flow isn't blocked for anyone
  // who hasn't set up Turnstile keys yet while developing.
  if (!secret) {
    const isProd = process.env.NODE_ENV === "production"
    if (isProd) {
      console.error("[turnstile] TURNSTILE_SECRET_KEY is not set — rejecting signup.")
      return { success: false, errorCodes: ["missing-secret-key"] }
    }
    return { success: true }
  }

  if (!token) {
    return { success: false, errorCodes: ["missing-input-response"] }
  }

  try {
    const body = new URLSearchParams({ secret, response: token })
    if (remoteIp) body.set("remoteip", remoteIp)

    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    })

    const data = (await res.json()) as { success: boolean; "error-codes"?: string[] }
    return { success: !!data.success, errorCodes: data["error-codes"] }
  } catch (err) {
    console.error("[turnstile] Verification request failed:", err)
    // Network hiccup talking to Cloudflare shouldn't be indistinguishable
    // from a real bot — but it also shouldn't silently pass. Treat as a
    // failure; the user can just retry (Turnstile tokens are one-time use
    // anyway, so resubmitting with a fresh token is the normal flow).
    return { success: false, errorCodes: ["internal-verify-error"] }
  }
}
