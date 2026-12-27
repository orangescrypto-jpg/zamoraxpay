// lib/privateRoutes.ts
// Single source of truth for "this path is authenticated app UI, not
// public/crawlable marketing or blog content." Used by:
//   - middleware.ts (auth redirect gating)
//   - AdSenseLoader (skip loading the AdSense script entirely)
//   - Footer (skip rendering the footer ad unit)
// Keeping one shared list means adding a new protected page in one
// place automatically keeps ads off it too — no second list to forget
// to update.

export const PROTECTED_PREFIXES = [
  "/dashboard",
  "/wallet",
  "/reseller",
  "/history",
  "/beneficiaries",
  "/settings",
  "/withdraw",
  "/spin",
  "/play",
  "/rewards",
  "/referrals",
  "/refund",
  "/ambassador",
  "/daily-streak",
  "/cashback",
  // GIFT SERVICES hub and creation (logged-in only). /gift/redeem is
  // deliberately NOT here: the redeem page itself handles the logged-out
  // state with a Log in / Sign up prompt that keeps the code.
  "/gifts",
]

export const ADMIN_PREFIX = "/admin"

// /reset-password is deliberately NOT in this list: password-recovery
// visitors arrive with a Supabase recovery session, so the
// "redirect logged-in users to /dashboard" rule in middleware.ts must
// not fire there — they need to reach the set-new-password form.
export const AUTH_PREFIXES = ["/login", "/signup", "/forgot-password"]

/**
 * True for any authenticated app route (dashboard/wallet/etc.), the
 * admin panel, or the login/signup pages themselves — i.e. any page
 * where showing AdSense is either against policy (sensitive account
 * data on screen), pointless (page is noindex'd, never crawled), or
 * just visually wrong (auth forms).
 */
export function isPrivatePath(pathname: string | null | undefined): boolean {
  if (!pathname) return false
  if (pathname.startsWith(ADMIN_PREFIX)) return true
  if (AUTH_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return true
  return PROTECTED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))
}
