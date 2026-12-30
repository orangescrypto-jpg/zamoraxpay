// lib/auth-server.ts
// Server-side auth helpers for API routes.
// Verifies Supabase session from cookies (or bearer token), checks
// admin_users table for elevated access.
//
// CPU / INVOCATION FIX — LOCAL JWT VERIFICATION
// getUserFromRequest() used to call supabase.auth.getUser() on EVERY
// API request: one HTTPS round-trip to Supabase (one Workers subrequest
// + full network latency) just to learn the caller's user id, again on
// every order-status poll tick, every wallet balance read, every
// pricing fetch. Supabase access tokens are HS256 JWTs signed with the
// project's JWT secret, so when SUPABASE_JWT_SECRET is configured the
// token is verified HERE with crypto.subtle — zero network cost:
//
//   1. Bearer token (what the client hooks send) or the @supabase/ssr
//      session cookie is extracted from the request.
//   2. Signature (HMAC-SHA256) + expiry are verified locally.
//   3. user.id = the token's `sub` claim. Routes only ever consume
//      user.id from this helper (role/status lookups go through D1),
//      so a minimal { id, email } user object is sufficient.
//
// ANY failure — secret not set, asymmetric-key project (alg ≠ HS256),
// expired/malformed token, missing Web Crypto — falls through to the
// original supabase.auth.getUser() path, so nothing breaks when the
// env var is absent or Supabase rotates to new signing keys. The
// secret is the legacy "JWT Secret" on Supabase → Settings → API.

import { NextRequest, NextResponse } from "next/server"
import { createServerClient } from "@supabase/ssr"
import { d1Query } from "@/lib/d1"
import { isNumberBlocked } from "@/src/services/blockedNumbers"

function buildSupabaseFromRequest(req: NextRequest) {
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return req.cookies.getAll()
        },
        setAll() {
          // Read-only in API route context — session refresh handled by middleware
        },
      },
    },
  )
}

// ── Local JWT verification ───────────────────────────────────────────

function base64UrlDecode(segment: string): Uint8Array {
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/")
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * Pulls the access token out of the @supabase/ssr session cookie when
 * no bearer token was sent. Handles the two shapes @supabase/ssr
 * writes: single cookie `sb-<ref>-auth-token` (JSON, possibly
 * "base64-" prefixed) and chunked `sb-<ref>-auth-token.0`/`.1`/…
 * (joined in index order). Anything unparseable returns null and the
 * caller falls back to the Supabase network path.
 */
function readAccessTokenFromCookies(req: NextRequest): string | null {
  const cookies = req.cookies.getAll()
  const baseNames = new Set<string>()
  for (const cookie of cookies) {
    const base = cookie.name.replace(/\.\d+$/, "")
    if (/^sb-.+-auth-token$/.test(base) || base === "sb-access-token") baseNames.add(base)
  }

  for (const base of baseNames) {
    const chunkPattern = new RegExp(`^${base}\\.(\\d+)$`)
    const chunks = cookies
      .filter((c) => c.name === base || chunkPattern.test(c.name))
      .sort((a, b) => {
        const ai = a.name === base ? 0 : Number(chunkPattern.exec(a.name)![1])
        const bi = b.name === base ? 0 : Number(chunkPattern.exec(b.name)![1])
        return ai - bi
      })
    const joined = chunks
      .map((c) => (c.value.startsWith("base64-") ? tryAtob(c.value.slice(7)) : c.value))
      .join("")

    try {
      const parsed = JSON.parse(joined)
      if (typeof parsed?.access_token === "string" && parsed.access_token.split(".").length === 3) {
        return parsed.access_token
      }
    } catch {
      // Not JSON — maybe the raw value IS the token itself.
      if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(joined)) return joined
    }
  }
  return null
}

function tryAtob(value: string): string {
  try {
    return atob(value)
  } catch {
    return value
  }
}

interface LocalUser {
  id: string
  email: string | null
}

async function verifySupabaseAccessToken(token: string): Promise<LocalUser | null> {
  const secret = process.env.SUPABASE_JWT_SECRET
  const subtle = (globalThis as any)?.crypto?.subtle
  if (!secret || !subtle) return null

  const parts = token.split(".")
  if (parts.length !== 3) return null
  const [header64, payload64, signature64] = parts

  let header: any
  let payload: any
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlDecode(header64)))
    payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload64)))
  } catch {
    return null
  }

  // Only HS256 is verifiable with the project JWT secret. Supabase
  // projects on the newer asymmetric signing keys (ES256/RS256) fall
  // through to the network verification path below.
  if (header?.alg !== "HS256") return null

  // Expiry, with a small clock-skew allowance. An expired token is NOT
  // a verification failure worth a network round-trip: @supabase/ssr
  // refreshes it client-side, and the middleware session-refresh path
  // handles the cookie case.
  if (payload?.role !== "authenticated" || typeof payload?.exp !== "number") return null
  if (payload.exp * 1000 < Date.now() - 30_000) return null
  if (typeof payload?.sub !== "string" || payload.sub.length === 0) return null

  try {
    const key = await subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    )
    const valid = await subtle.verify(
      "HMAC",
      key,
      base64UrlDecode(signature64),
      new TextEncoder().encode(`${header64}.${payload64}`),
    )
    if (!valid) return null
  } catch {
    return null
  }

  return { id: payload.sub, email: typeof payload.email === "string" ? payload.email : null }
}

// Exported for routes that need to *optionally* identify the caller
// without requiring auth — e.g. push subscribe/unsubscribe, which must
// work for logged-out visitors too but still tags the subscription with
// a user_id when a valid session happens to be present.
export async function getUserFromRequest(req: NextRequest) {
  const authHeader = req.headers.get("authorization") ?? req.headers.get("Authorization")
  const bearerToken = authHeader?.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : null

  // CPU FIX: verify locally first — zero subrequests, zero latency.
  // The Supabase network call below only runs when local verification
  // is impossible or fails.
  const candidate = bearerToken ?? readAccessTokenFromCookies(req)
  if (candidate) {
    const localUser = await verifySupabaseAccessToken(candidate)
    if (localUser) return { user: localUser as any, error: null }
  }

  const supabase = buildSupabaseFromRequest(req)

  if (bearerToken) {
    const { data, error } = await supabase.auth.getUser(bearerToken)
    if (!error && data.user) return { user: data.user, error: null }
  }

  const { data, error } = await supabase.auth.getUser()
  return { user: data.user, error }
}

async function getAdminRole(uid: string, nativeDB?: unknown): Promise<string | null> {
  try {
    const result = await d1Query("SELECT role FROM admin_users WHERE id = ? LIMIT 1", [uid], nativeDB)
    const rows = (result as any)?.results ?? []
    return rows[0]?.role ?? null
  } catch {
    return null
  }
}

// users.status lookup cache, isolate-local. requireAuth() runs on every
// authenticated API call and hits this query every time — one D1
// subrequest per call, multiplied by hot endpoints like the
// order-status poll (every few seconds while a purchase is pending).
// 60s TTL: an admin suspend/freeze takes up to a minute to bite —
// acceptable for a suspension gate, and the pin/withdrawal flows re-check
// their own authorization paths regardless.
const USER_STATUS_TTL_MS = 60_000
const userStatusCache = new Map<string, { status: string | null; at: number }>()

async function getUserStatus(uid: string, nativeDB?: unknown): Promise<string | null> {
  const cached = userStatusCache.get(uid)
  if (cached && Date.now() - cached.at < USER_STATUS_TTL_MS) return cached.status
  try {
    const result = await d1Query("SELECT status FROM users WHERE id = ? LIMIT 1", [uid], nativeDB)
    const rows = (result as any)?.results ?? []
    const status = rows[0]?.status ?? null
    // Bounded cache: clear rather than evict — the map holds ~100
    // bytes/entry and 1000 entries already implies a very busy isolate.
    if (userStatusCache.size > 1000) userStatusCache.clear()
    userStatusCache.set(uid, { status, at: Date.now() })
    return status
  } catch {
    return null
  }
}

type AuthResult =
  | { ok: true; uid: string; role: string | null; error: null }
  | { ok: false; uid: null; role: null; error: NextResponse }

const ROLE_RANK: Record<string, number> = {
  moderator: 1,
  admin: 2,
  super_admin: 3,
}

/** Requires a valid, non-suspended/frozen ZamoraxPay customer session. */
export async function requireAuth(req: NextRequest, nativeDB?: unknown): Promise<AuthResult> {
  const { user, error } = await getUserFromRequest(req)

  if (error || !user) {
    return { ok: false, uid: null, role: null, error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }
  }

  const status = await getUserStatus(user.id, nativeDB)
  if (status === "suspended" || status === "frozen") {
    return {
      ok: false,
      uid: null,
      role: null,
      error: NextResponse.json({ error: "Account is suspended. Contact support." }, { status: 403 }),
    }
  }

  return { ok: true, uid: user.id, role: null, error: null }
}

/**
 * requireAuth + blocked-number gate. Use on every route that spends money
 * or plays the spin. If the account's phone number is on the admin blocklist
 * (/admin/blocked-numbers) the request is refused. Reads D1 fresh (no cache)
 * so a block or unblock takes effect on the very next request. Fails open if
 * the blocked_numbers table does not exist yet.
 */
export async function requirePurchaser(req: NextRequest, nativeDB?: unknown): Promise<AuthResult> {
  const auth = await requireAuth(req, nativeDB)
  if (!auth.ok) return auth

  try {
    const result = await d1Query("SELECT phone FROM users WHERE id = ? LIMIT 1", [auth.uid], nativeDB)
    const phone = ((result as any)?.results ?? [])[0]?.phone
    if (await isNumberBlocked(phone, nativeDB)) {
      return {
        ok: false,
        uid: null,
        role: null,
        error: NextResponse.json(
          { error: "Purchases are disabled on this account. Please contact support.", code: "number_blocked" },
          { status: 403 },
        ),
      }
    }
  } catch (err) {
    // D1 error while reading the account's phone: the blocklist is NOT
    // enforced for this request. Failing open keeps purchases flowing during
    // a D1 hiccup, but it must never be silent - a blocked number slipping
    // through looks exactly like "the blocklist doesn't work" from the
    // admin's side, so log it loudly every time it happens.
    console.error("[requirePurchaser] blocked-number gate SKIPPED for user", auth.uid, "- D1 read failed:", err)
  }

  return auth
}

/**
 * Requires the caller to be listed in admin_users with ANY staff role
 * (moderator, admin, or super_admin) — the floor for anything in the
 * admin panel at all. Use this for routes moderators are allowed to
 * touch (users list/detail, suspend/reactivate, fraud review,
 * transaction/order viewing). For anything moderators should NOT
 * touch (pricing, provider credentials, banners, pages, blog, feature
 * flags, permanent delete), use requireAdmin or requireSuperAdmin
 * instead — those explicitly exclude moderator.
 */
export async function requireStaff(req: NextRequest, nativeDB?: unknown): Promise<AuthResult> {
  const { user, error } = await getUserFromRequest(req)

  if (error || !user) {
    return { ok: false, uid: null, role: null, error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }
  }

  const role = await getAdminRole(user.id, nativeDB)
  if (!role || !(role in ROLE_RANK)) {
    return { ok: false, uid: null, role: null, error: NextResponse.json({ error: "Staff access required" }, { status: 401 }) }
  }

  return { ok: true, uid: user.id, role, error: null }
}

/**
 * Requires 'admin' or 'super_admin' specifically — excludes moderator.
 * Use this for routes that change site configuration: feature flags,
 * pricing, banners, site pages, blog, and user status changes.
 */
export async function requireAdmin(req: NextRequest, nativeDB?: unknown): Promise<AuthResult> {
  const { user, error } = await getUserFromRequest(req)

  if (error || !user) {
    return { ok: false, uid: null, role: null, error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }
  }

  const role = await getAdminRole(user.id, nativeDB)
  if (!role || (ROLE_RANK[role] ?? 0) < ROLE_RANK.admin) {
    return { ok: false, uid: null, role: null, error: NextResponse.json({ error: "Admin access required" }, { status: 401 }) }
  }

  return { ok: true, uid: user.id, role, error: null }
}

/** Requires super_admin specifically (for sensitive actions like provider credentials, permanent delete). */
export async function requireSuperAdmin(req: NextRequest, nativeDB?: unknown): Promise<AuthResult> {
  const result = await requireAdmin(req, nativeDB)
  if (!result.ok) return result
  if (result.role !== "super_admin") {
    return {
      ok: false,
      uid: null,
      role: null,
      error: NextResponse.json({ error: "Super admin access required" }, { status: 403 }),
    }
  }
  return result
}
