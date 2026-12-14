// src/services/providers/nomba-auth.ts
// Shared OAuth2 client-credentials token helper for BOTH Nomba adapters
// (payment + VTU). Nomba does not use a single static secret key the
// way Korapay/Paystack do: every API call carries a short-lived bearer
// access token obtained from POST /v1/auth/token/issue, plus the
// merchant's accountId header. See
// https://developer.nomba.com/docs/getting-started/authentication and
// the "Obtain access token" API reference (verified December 2026):
//
//   POST {baseUrl}/v1/auth/token/issue
//   Headers: { accountId: <account id>, Content-Type: application/json }
//   Body:    { grant_type: "client_credentials", client_id, client_secret }
//   200:     { code, description, data: { businessId, access_token,
//              refresh_token, expiresAt } }
//
// This module exists so the token-fetch/caching logic is written ONCE:
// both src/services/providers/payment/nomba.ts and
// src/services/providers/vtu/nomba.ts authenticate against the same
// Nomba merchant account with the same client-credentials flow, and
// duplicating it in two files would guarantee they drift apart.
//
// Caching: tokens are cached in-memory keyed by accountId and refreshed
// ~5 minutes before expiry, so a burst of requests never fetches a new
// token per request (Nomba rate-limits the auth endpoint like any
// other). Note this is a per-isolate cache (Cloudflare Workers / Node):
// each isolate warms its own cache on first use, which is the same
// tradeoff every other in-memory cache in this codebase makes.
//
// CREDENTIAL STORAGE TRADEOFF (deliberate choice, not an accident):
// Nomba's payment and VTU adapters authenticate against the SAME
// merchant account with the SAME accountId/clientId/clientSecret, but
// this codebase's config.ts ties each provider's credentials_json to
// its own table (payment_provider_configs vs vtu_provider_configs), so
// the admin enters the Nomba triple twice - once on the payment row,
// once on the VTU row. The alternatives considered were (a) a shared
// "nomba" convenience credential var the admin UI pre-fills into both
// forms, and (b) having one adapter read the other table's row. (a)
// needs new admin-UI plumbing and (b) breaks the table-per-provider
// pattern the whole config layer is built on, so the simple, consistent
// two-entry approach was kept - the admin note on the Providers page
// says explicitly that the same three values go in both rows. Rotating
// the keys means updating both rows.

import { fetchWithRetry } from "@/lib/fetch-with-retry"

const NOMBA_DEFAULT_BASE_URL = "https://api.nomba.com"

/**
 * Resolves the Nomba API base URL. credentials.baseUrl (admin panel)
 * overrides the NOMBA_BASE_URL env var, which overrides the production
 * default. Point it at https://sandbox.nomba.com to run against the
 * Nomba sandbox.
 */
export function resolveNombaBaseUrl(credentialsBaseUrl?: string): string {
  const raw = (credentialsBaseUrl || process.env.NOMBA_BASE_URL || NOMBA_DEFAULT_BASE_URL).trim()
  return raw.replace(/\/+$/, "") // strip trailing slash(es)
}

interface CachedToken {
  accessToken: string
  // Epoch millis after which the token should be considered expired.
  // Stored as an absolute deadline, refreshed EARLY (see below).
  expiresAtMs: number
}

// Module-level cache keyed by accountId. One Nomba merchant account =
// one token; different admin-configured accountIds get separate slots.
const tokenCache = new Map<string, CachedToken>()

// Refresh this many milliseconds before the documented expiry, so a
// token that is technically still valid is never used for a request
// that outlives it (in-flight requests + clock skew margin).
const EARLY_REFRESH_MS = 5 * 60_000 // 5 minutes

// Parse Nomba's expiresAt (ISO date-time string) into epoch millis.
// Falls back to a conservative 10-minute lifetime if the header/field
// is missing or unparseable - never trust a token forever.
function parseExpiry(expiresAt: unknown): number {
  const FALLBACK_TTL_MS = 10 * 60_000
  if (typeof expiresAt !== "string" || !expiresAt) return Date.now() + FALLBACK_TTL_MS
  const parsed = Date.parse(expiresAt)
  if (Number.isNaN(parsed)) return Date.now() + FALLBACK_TTL_MS
  return parsed
}

export class NombaCredentialsMissingError extends Error {
  constructor() {
    super(
      "Nomba credentials not configured: need accountId, clientId and clientSecret (admin panel credentials_json or NOMBA_ACCOUNT_ID / NOMBA_CLIENT_ID / NOMBA_CLIENT_SECRET env vars)",
    )
    this.name = "NombaCredentialsMissingError"
  }
}

/**
 * Returns a current bearer access token for the given Nomba account,
 * fetching a new one via client-credentials only when the cached one is
 * missing or within the early-refresh window.
 *
 * Throws NombaCredentialsMissingError (not a generic error) when any of
 * the three credential values is absent, so callers can distinguish
 * "not configured yet" from "Nomba is down".
 */
export async function getNombaAccessToken(
  accountId: string,
  clientId: string,
  clientSecret: string,
  baseUrl: string,
): Promise<string> {
  if (!accountId || !clientId || !clientSecret) throw new NombaCredentialsMissingError()

  const cached = tokenCache.get(accountId)
  if (cached && Date.now() < cached.expiresAtMs - EARLY_REFRESH_MS) {
    return cached.accessToken
  }

  const res = await fetchWithRetry(
    `${baseUrl}/v1/auth/token/issue`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        accountId,
      },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      }),
    },
    // Safe to retry: issuing a client-credentials token is idempotent
    // (it just mints/returns a token, moves no money).
    { retries: 2, timeoutMs: 15_000 },
  )

  const json = (await res.json().catch(() => null)) as any
  const accessToken = json?.data?.access_token
  if (!res.ok || !accessToken) {
    throw new Error(`Nomba token issue failed (HTTP ${res.status}): ${json?.description ?? json?.message ?? "no access_token in response"}`)
  }

  const entry: CachedToken = {
    accessToken,
    expiresAtMs: parseExpiry(json?.data?.expiresAt),
  }
  tokenCache.set(accountId, entry)
  return entry.accessToken
}

/**
 * Convenience wrapper the adapters use for every Nomba API call:
 * resolves credentials (admin panel values first, env fallback second),
 * gets a cached token, and returns ready-to-use request headers
 * (Authorization bearer + the required accountId header). Throws
 * NombaCredentialsMissingError when credentials are absent.
 */
export async function buildNombaAuthHeaders(
  credentials: Record<string, string | undefined>,
): Promise<{ headers: Record<string, string>; baseUrl: string; accountId: string }> {
  const accountId = credentials.accountId || process.env.NOMBA_ACCOUNT_ID || ""
  const clientId = credentials.clientId || process.env.NOMBA_CLIENT_ID || ""
  const clientSecret = credentials.clientSecret || process.env.NOMBA_CLIENT_SECRET || ""
  if (!accountId || !clientId || !clientSecret) throw new NombaCredentialsMissingError()

  const baseUrl = resolveNombaBaseUrl(credentials.baseUrl)
  const accessToken = await getNombaAccessToken(accountId, clientId, clientSecret, baseUrl)

  return {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      accountId,
      "Content-Type": "application/json",
    },
    baseUrl,
    accountId,
  }
}
