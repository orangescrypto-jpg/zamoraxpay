// app/api/signup-config/route.ts
// Public, read-only. Serves config the signup page's CAPTCHA widget needs
// at request time - specifically the Turnstile SITE key (never the secret).
//
// Why this exists: NEXT_PUBLIC_* vars are inlined into the client bundle at
// `next build` time, not read at Workers runtime. That meant the signup
// page's CAPTCHA depended on the build environment having
// NEXT_PUBLIC_TURNSTILE_SITE_KEY set - easy to miss, and it silently
// disabled the widget (and therefore the submit button) when it was,
// with no visible error. Fetching it here instead means the admin-set D1
// value (or the env var as a fallback) is picked up on every page load,
// no rebuild required.
//
// Safe to expose: the site key is meant to be public and rendered
// client-side anyway - see lib/turnstile.ts for the SECRET key, which
// never leaves the server.
import { NextResponse } from "next/server"
import { getTurnstileSiteKey } from "@/src/services/siteSettings"

export async function GET() {
  const siteKey = await getTurnstileSiteKey().catch(() => null)
  return NextResponse.json(
    { turnstileSiteKey: siteKey },
    // no-store: this is a one-line public value and must NEVER be served
    // stale. A cached old key here means "widget renders with a key that
    // no longer matches the secret" -> every signup rejected with
    // invalid-input-response until the cache expires. Cheap endpoint,
    // always fetch it fresh (browser + Cloudflare edge).
    { headers: { "Cache-Control": "no-store" } },
  )
}
