// app/api/auth/signup/route.ts
// ZamoraxPay signup: creates the Supabase auth user, creates the
// matching D1 profile row, generates a referral code.
//
// Email verification is handled ENTIRELY by Supabase's own "Confirm
// email" setting (Authentication > Settings in the Supabase dashboard)
// — not by any code in this app. If that setting is ON, Supabase sends
// its own confirmation email and the user can't log in until they
// click it. If it's OFF, the account is usable immediately. Toggling
// it is a Supabase dashboard action, not a deploy.
//
// Phone number is collected as a plain profile field (useful as a
// contact number / for beneficiary defaults) but is NOT verified —
// there is no OTP step in this flow.
//
// Cloudflare Turnstile CAPTCHA (see lib/turnstile.ts) gates this route —
// a missing/invalid token is rejected with 400 before anything is
// created. This is the actual bot/multi-signup-bonus defense; the
// IP/device/pattern checks further down are soft fraud *flags* only.

import { isNumberBlocked } from "@/src/services/blockedNumbers"
import { NextRequest, NextResponse } from "next/server"
import { randomUUID } from "crypto"

// This route reads the "new_user_registration" feature flag live from D1
// on every request. Without forcing it dynamic, Cloudflare/Next can cache
// an earlier response (e.g. the "registrations are closed" error) and
// keep serving it even after an admin flips the flag back on.
export const dynamic = "force-dynamic"
export const revalidate = 0
import { createServiceRoleClient } from "@/src/services/providers/supabase/server"
import { d1Query } from "@/lib/d1"
import { sendWelcomeEmail } from "@/src/services/email"
import { awardSignupBonus } from "@/src/services/signupBonus"
import { isFeatureEnabled } from "@/src/services/config"
import { verifyTurnstileToken } from "@/lib/turnstile"

function generateReferralCode(): string {
  return "ZP" + Math.random().toString(36).slice(2, 8).toUpperCase()
}

// Splits "sapturup19@gmail.com" into { stem: "sapturup", suffix: "19" } so
// batch-created accounts like sapturupa3 / sapturup0 / sapturup15 /
// sapturup19 are recognisable as the same stem with a changing numeric
// tail. Returns null when the local part has no trailing digits to vary
// (an ordinary email never matches anything in that case).
function splitEmailStem(email: string): { stem: string; domain: string } | null {
  const [local, domain] = email.toLowerCase().split("@")
  if (!local || !domain) return null
  const match = local.match(/^(.*?)(\d+)$/)
  if (!match) return null
  return { stem: match[1], domain }
}

export interface SignupPatternHit {
  reason: "sequential_phone" | "sequential_email"
  detail: string
}

// Best-effort pattern detector, same spirit as the IP/device check above:
// never blocks signup, only raises a fraud_flags row (see
// app/api/admin/fraud/route.ts) for a human to review. Looks for the
// exact batch-signup pattern seen in practice: a cluster of phone numbers
// whose last few digits are close together, or a cluster of emails that
// share everything except a trailing number (sapturup0@, sapturup15@,
// sapturup19@gmail.com).
async function detectSignupPatterns(phone: string, email: string): Promise<SignupPatternHit[]> {
  const hits: SignupPatternHit[] = []

  // Sequential phone: compare this number's last 4 digits, as an integer,
  // against every OTHER phone sharing the same 7-digit prefix (so this
  // only ever compares within the same carrier block, never across
  // unrelated prefixes). A hit means at least PHONE_CLUSTER_SIZE numbers
  // in that block (including this new one) sit within PHONE_GAP of each
  // other - e.g. ...0221, ...0223, ...0226, ...0229 are all within 8 of
  // each other, which a handful of organic signups on the same network
  // essentially never produces by chance.
  const PHONE_CLUSTER_SIZE = 3
  const PHONE_GAP = 10
  const digits = phone.replace(/\D/g, "")
  if (digits.length >= 7) {
    const prefix = digits.slice(0, -4)
    const tail = Number(digits.slice(-4))
    if (!Number.isNaN(tail)) {
      const siblings = await d1Query("SELECT phone FROM users WHERE phone LIKE ?", [`${prefix}%`])
      const tails = (siblings.results ?? [])
        .map((r: any) => Number(String(r.phone).replace(/\D/g, "").slice(-4)))
        .filter((n: number) => !Number.isNaN(n))
      const clusterSize = tails.filter((n: number) => Math.abs(n - tail) <= PHONE_GAP).length + 1 // +1 for this signup
      if (clusterSize >= PHONE_CLUSTER_SIZE) {
        hits.push({ reason: "sequential_phone", detail: `${clusterSize} phone numbers within ${PHONE_GAP} of each other in the ${prefix}xxxx block` })
      }
    }
  }

  // Sequential email: same local-part stem (everything before a trailing
  // number) and same domain, shared by at least EMAIL_CLUSTER_SIZE
  // accounts including this one - e.g. sapturup0 / sapturup15 / sapturup19.
  const EMAIL_CLUSTER_SIZE = 3
  const parsed = splitEmailStem(email)
  if (parsed) {
    const siblings = await d1Query("SELECT email FROM users WHERE email LIKE ?", [`${parsed.stem}%@${parsed.domain}`])
    const matching = (siblings.results ?? []).filter((r: any) => splitEmailStem(String(r.email))?.stem === parsed.stem)
    const clusterSize = matching.length + 1 // +1 for this signup
    if (clusterSize >= EMAIL_CLUSTER_SIZE) {
      hits.push({ reason: "sequential_email", detail: `${clusterSize} emails sharing the "${parsed.stem}" stem on ${parsed.domain}` })
    }
  }

  return hits
}

export async function POST(req: NextRequest) {
  // Admin-controlled on/off switch (Admin > Feature Flags >
  // "New User Registration", key: new_user_registration). Seeded ON
  // in migrations/2026-12-registration-flag.sql; isFeatureEnabled()
  // defaults to true if the row is ever missing, so a bad migration
  // run never silently locks out new users.
  if (!(await isFeatureEnabled("new_user_registration"))) {
    return NextResponse.json(
      { error: "New registrations are currently closed." },
      { status: 403 },
    )
  }

  try {
    const { phone, email, password, fullName, referredByCode, deviceHash, turnstileToken } = await req.json()

    if (!email || !phone || !password || !fullName) {
      return NextResponse.json({ error: "Email, phone, password, and full name are required" }, { status: 400 })
    }
    if (password.length < 8) {
      return NextResponse.json({ error: "Password must be at least 8 characters" }, { status: 400 })
    }

    // Best-effort fraud signals, never a blocker. Nigerian mobile/NAT
    // networks legitimately share IPs across unrelated people, so this
    // is only ever used to FLAG a likely duplicate for an admin to
    // review (see admin/users list), never to reject the signup.
    const signupIp = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null
    const signupDeviceHash = typeof deviceHash === "string" && deviceHash ? deviceHash.slice(0, 128) : null

    // CAPTCHA gate — unlike the fraud signals above, this one actually
    // rejects the request. It's what stops a script from calling this
    // route directly (curl/Playwright/etc.) to farm signup bonuses, which
    // nothing else here prevents: the IP/device checks only flag after
    // the fact, and a bot can trivially randomize phone/email to dodge
    // the sequential-pattern detector. See lib/turnstile.ts.
    const { success: captchaOk } = await verifyTurnstileToken(turnstileToken, signupIp)
    if (!captchaOk) {
      return NextResponse.json(
        { error: "We couldn't verify you're human. Please refresh the page and try again." },
        { status: 400 },
      )
    }

    const supabase = createServiceRoleClient()

    // Check email uniqueness before creating the Supabase auth user, for
    // the same reason as the phone check below — avoids depending on
    // Supabase's own duplicate-email error shape/wording downstream.
    const existingEmail = await d1Query("SELECT id FROM users WHERE email = ?", [email])
    if (existingEmail.results?.length) {
      return NextResponse.json({ error: "This email is already registered. Try logging in instead." }, { status: 409 })
    }

    // Admin-blocked numbers cannot register (spin/abuse bans).
    if (await isNumberBlocked(phone)) {
      return NextResponse.json({ error: "This phone number cannot be used to register. Contact support." }, { status: 403 })
    }

    // Check phone uniqueness before creating the Supabase auth user, so
    // we don't end up with an orphaned auth user when this fails.
    const existingPhone = await d1Query("SELECT id FROM users WHERE phone = ?", [phone])
    if (existingPhone.results?.length) {
      return NextResponse.json({ error: "This phone number is already registered. Try logging in instead." }, { status: 409 })
    }

    // email_confirm is left unset (defaults to Supabase's own project
    // setting) so the "Confirm email" toggle in the Supabase dashboard
    // is what actually governs whether this user can log in
    // immediately or must click a confirmation link first.
    const { data: authData, error: authError } = await supabase.auth.admin.createUser({
      email,
      password,
    })

    if (authError || !authData.user) {
      const isDuplicateEmail =
        authError?.message?.toLowerCase().includes("already registered") ||
        authError?.message?.toLowerCase().includes("already exists") ||
        authError?.status === 422

      const message = isDuplicateEmail
        ? "This email is already registered. Try logging in instead."
        : authError?.message ?? "Signup failed"

      return NextResponse.json({ error: message }, { status: isDuplicateEmail ? 409 : 400 })
    }

    const uid = authData.user.id
    const referralCode = generateReferralCode()

    let referredByUserId: string | null = null
    if (referredByCode) {
      const referrer = await d1Query("SELECT id FROM users WHERE referral_code = ?", [referredByCode])
      referredByUserId = referrer.results?.[0]?.id ?? null
    }

    // Flag only — see signupIp/signupDeviceHash comment above. A hit here
    // never blocks signup; it just means awardSignupBonus is skipped and
    // the admin users list shows a "possible duplicate" badge so a human
    // decides whether to suspend the account.
    //
    // A device-hash match alone is enough — two unrelated people do not
    // innocently share a browser's localStorage. An IP match alone is
    // NOT enough on its own: Nigerian mobile/NAT networks (CGNAT) and
    // shared offices/households legitimately put multiple unrelated
    // customers behind the same IP, which would otherwise flag innocent
    // people. So an IP-only match only counts once that IP already has
    // IP_DUPE_THRESHOLD or more existing accounts — occasional sharing
    // stays under the threshold; a fraud ring farming the same network
    // crosses it.
    const IP_DUPE_THRESHOLD = 3
    let isLikelyDuplicateSignup = false
    if (signupDeviceHash) {
      const deviceMatch = await d1Query(
        "SELECT id FROM users WHERE signup_device_hash = ? LIMIT 1",
        [signupDeviceHash],
      )
      isLikelyDuplicateSignup = !!deviceMatch.results?.length
    }
    if (!isLikelyDuplicateSignup && signupIp) {
      const ipCount = await d1Query(
        "SELECT COUNT(*) AS n FROM users WHERE signup_ip = ?",
        [signupIp],
      )
      isLikelyDuplicateSignup = Number((ipCount.results?.[0] as any)?.n ?? 0) >= IP_DUPE_THRESHOLD
    }

    try {
      await d1Query(
        `INSERT INTO users (id, phone, email, full_name, tier, status, referral_code, referred_by_user_id, signup_ip, signup_device_hash)
         VALUES (?, ?, ?, ?, 'retail', 'active', ?, ?, ?, ?)`,
        [uid, phone, email, fullName, referralCode, referredByUserId, signupIp, signupDeviceHash],
      )

      await d1Query("INSERT INTO wallets (id, user_id, balance_kobo) VALUES (?, ?, 0)", [randomUUID(), uid])

      // Best-effort — a pattern-detection hiccup should never fail the
      // whole signup. Only runs against the number/email just inserted,
      // never blocks it. A hit here raises a fraud_flags row (same
      // workflow as every other fraud flag — Admin > Fraud) so a human
      // reviews it, AND skips the signup bonus the same way an IP/device
      // duplicate does below.
      let hasPatternHit = false
      try {
        const patternHits = await detectSignupPatterns(phone, email)
        hasPatternHit = patternHits.length > 0
        for (const hit of patternHits) {
          await d1Query(
            `INSERT INTO fraud_flags (id, user_id, reason, notes) VALUES (?, ?, ?, ?)`,
            [randomUUID(), uid, hit.reason, hit.detail],
          )
        }
      } catch (err) {
        console.error("[signup] Pattern detection failed:", err)
      }

      // Best-effort — a signup bonus hiccup should never fail the whole
      // signup (the account and wallet are already valid at this point).
      // creditWallet is idempotent on its own reference, so this is also
      // safe to leave as fire-and-forget without risking a double credit
      // if something upstream ever retries this whole request.
      // Skipped (not blocked) for a likely-duplicate signup or a detected
      // phone/email pattern - the account still works, it just doesn't
      // farm another signup bonus until an admin reviews it.
      if (!isLikelyDuplicateSignup && !hasPatternHit) {
        await awardSignupBonus(uid).catch((err: unknown) =>
          console.error("[signup] Signup bonus award failed:", err),
        )
      }

      if (referredByUserId) {
        await d1Query(
          "INSERT INTO referrals (id, referrer_user_id, referred_user_id, bonus_awarded, bonus_kobo) VALUES (?, ?, ?, 0, 0)",
          [randomUUID(), referredByUserId, uid],
        )
      }
    } catch (dbErr) {
      // Roll back the Supabase auth user so a failed D1 write doesn't
      // leave an orphaned account blocking this email from ever
      // signing up successfully.
      await supabase.auth.admin.deleteUser(uid).catch((cleanupErr: unknown) =>
        console.error("[signup] Failed to roll back orphaned auth user:", cleanupErr),
      )

      const message = dbErr instanceof Error && dbErr.message.includes("UNIQUE constraint failed: users.phone")
        ? "This phone number is already registered. Try logging in instead."
        : "Signup failed. Please try again."
      return NextResponse.json({ error: message }, { status: 409 })
    }

    // Fire-and-forget — a slow/failed welcome email should never block
    // the signup response. This is separate from Supabase's own
    // confirmation email (if that project setting is on); this one is
    // just a friendly product welcome note.
    sendWelcomeEmail(email, fullName).catch((err: unknown) => console.error("[signup] Welcome email failed:", err))

    // IMPORTANT: supabase.auth.admin.createUser() never sends a
    // confirmation email itself, no matter what the project's "Confirm
    // email" setting is — Supabase's own docs say so explicitly (the
    // admin API is meant for backend-created accounts; use
    // inviteUserByEmail() or resend() to actually trigger mail). Since
    // this route uses createUser(), we have to trigger the send
    // ourselves here, the same way the "Resend confirmation" button
    // does — otherwise the very first confirmation email a user is
    // supposed to get on signup never goes out, and the account only
    // becomes reachable once they notice and click Resend.
    if (!authData.user.email_confirmed_at) {
      // supabase-js does NOT throw on failure - it returns { error } - so a
      // .catch() alone never fires and failures (SMTP down, rate limit,
      // bad redirect URL) used to vanish silently.
      try {
        const { error: resendError } = await supabase.auth.resend({
          type: "signup",
          email,
          options: { emailRedirectTo: `${process.env.NEXT_PUBLIC_APP_URL}/login` },
        })
        if (resendError) {
          console.error("[signup] Confirmation email NOT sent:", resendError.status, resendError.message)
        }
      } catch (err: unknown) {
        console.error("[signup] Confirmation email send failed:", err)
      }
    }

    return NextResponse.json({
      user: {
        id: uid,
        phone: phone ?? null,
        email,
        fullName,
        tier: "retail",
        status: "active",
        referralCode,
      },
      // Tells the frontend whether to show "check your email" messaging.
      // Supabase returns a null confirmed_at when email confirmation is
      // required; a non-null value means the project has email
      // confirmation OFF (or it auto-confirmed), and the user can log
      // in immediately.
      requiresEmailConfirmation: !authData.user.email_confirmed_at,
    })
  } catch (err) {
    console.error("[signup] Unexpected error:", err)
    return NextResponse.json({ error: "Signup failed. Please try again." }, { status: 500 })
  }
}
