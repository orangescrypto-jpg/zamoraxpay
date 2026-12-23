// app/api/vtu/betting/platforms/route.ts
// app/api/vtu/betting/platforms/route.ts
// Dynamic betting platform list for the Fund Betting Wallet page.
//
// Unions the platforms both providers' synced catalogs actually offer:
//   - mySubwallet:  credentials.bettingBillerIds     (GET /api/betting-billers,
//                    synced by syncMySubwalletPlans)
//   - ClubKonnect:  credentials.clubkonnectBettingCodes (GET /APIBettingTypeV2.asp,
//                    synced by syncClubkonnectBetting)
// deduped by normalized display name (lowercase, letters+digits only — the
// exact same compression resolveBettingId() and
// resolveClubkonnectBettingCode() match on at purchase time), and only
// including providers that are currently ENABLED and support the "betting"
// service in vtu_provider_configs. A platform shown here therefore has at
// least one active provider that can fulfil it, and picking it can never hit
// a provider that doesn't offer it.
//
// Replaces the hardcoded PLATFORMS array the betting page used to ship:
// that list silently drifted from what the providers offer (e.g. SportyBet
// is only on ClubKonnect as "prd-sporty-bet"; a platform neither provider
// offers would debit, fail at every provider, and refund — a guaranteed
// failed transaction).
//
// Empty result = no enabled provider has any synced betting catalog (sync
// hasn't run yet, or every provider is toggled off) — the page falls back to
// its static list while this is loading, and shows a clear empty state if
// this comes back empty.
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { getActiveVtuProviders, getVtuProviderCredentials } from "@/src/services/config"

// Same normalization the adapters' resolvers use: trim, lowercase, strip
// everything except letters and digits ("Sporty Bet" -> "sportybet").
function normalizePlatformKey(name: string): string {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
}

function parseNameMap(raw: string | undefined): Record<string, string | number> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  try {
    // Only providers that are enabled AND support betting get their catalog
    // consulted — a disabled provider's platforms must not be offered.
    const activeProviders = await getActiveVtuProviders("betting")
    const activeKeys = new Set(activeProviders.map((p) => p.providerKey))

    // display name per normalized key; mySubwallet's catalog is read first
    // because its display names are what the UI has always shown, and a
    // dedupe collision keeps the first-seen name.
    const byKey = new Map<string, string>()

    if (activeKeys.has("mysubwallet")) {
      const credentials = await getVtuProviderCredentials("mysubwallet")
      const map = parseNameMap(credentials.bettingBillerIds)
      for (const [name] of Object.entries(map)) {
        const key = normalizePlatformKey(name)
        if (key && !byKey.has(key)) byKey.set(key, String(name).trim())
      }
    }

    if (activeKeys.has("clubkonnect")) {
      const credentials = await getVtuProviderCredentials("clubkonnect")
      const map = parseNameMap(credentials.clubkonnectBettingCodes)
      for (const [name] of Object.entries(map)) {
        const key = normalizePlatformKey(name)
        if (key && !byKey.has(key)) byKey.set(key, String(name).trim())
      }
    }

    const platforms = [...byKey.values()].sort((a, b) => a.localeCompare(b))
    return NextResponse.json({ platforms })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not load betting platforms" },
      { status: 500 },
    )
  }
}
