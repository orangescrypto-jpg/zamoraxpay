// src/services/providerPlanSync.ts
// src/services/providerPlanSync.ts
// Pulls ClubKonnect's live, no-auth plan/price list endpoints and
// upserts them into provider_plan_mappings, so an admin never has to
// hand-type plan IDs and wholesale costs for this provider — same
// spirit as VTUGate's international FX-rate live pricing, but for
// ClubKonnect's regular data bundle catalog.
//
// These specific ClubKonnect endpoints need only ?UserID= (no APIKey)
// per their docs, so this can run even before an admin finishes
// setting up ClubKonnect credentials — useful for previewing the
// catalog before going live.
//
// networkOrBiller is stored as the plain network name ("MTN", "Glo",
// "Airtel", "9mobile") to match the convention every other provider's
// mappings already use — NOT ClubKonnect's own 01/02/03/04 codes,
// which the clubkonnect.ts adapter re-derives at purchase time via its
// own NETWORK_CODE map.
//
// Only Data Bundle sync is implemented here today (the one with a
// genuine per-plan wholesale price list). Airtime pricing on
// ClubKonnect is a flat percentage discount off face value, not a
// per-item plan catalog, so it doesn't fit this same "sync a list of
// plan rows" shape — that stays configured the normal way
// (pricing_rules), same as VTUGate's non-plan-based services.
//
// Cable TV and exam pins (WAEC/JAMB) DO have genuine, no-auth,
// per-item catalog endpoints (APICableTVPackagesV2.asp,
// APIWAECPackagesV2.asp, APIJAMBPackagesV2.asp) — confirmed live
// against real responses, not assumed from docs — see
// syncClubkonnectCablePlans and syncClubkonnectExamPinPrices below.
// Cable TV packages do carry a PRODUCT_DISCOUNT_AMOUNT (their own
// authoritative charge-to-you price, already net of their flat
// per-provider discount), so despite that discount existing, the
// catalog is still a genuine per-package price list worth syncing —
// unlike electricity, which really has no per-item catalog at all
// (just a flat percentage off whatever amount the customer requests),
// so electricity remains configured manually via pricing_rules.
//
// Betting has a no-auth catalog endpoint too (APIBettingTypeV2.asp) —
// but it lists betting COMPANIES, not priced plans (betting funding is
// a flexible amount with a flat 0.05% provider discount), so
// syncClubkonnectBetting below writes the display-name -> code map the
// purchase adapter needs (credentials.clubkonnectBettingCodes) instead
// of provider_plan_mappings rows.

import { fetchWithRetry } from "@/lib/fetch-with-retry"
import {
  upsertPlanMapping,
  findMappingByNaturalKey,
  batchUpsertPlanMappings,
  prunePlanMappings,
  prunePlanMappingsForBiller,
  type PlanMappingInput,
} from "@/src/services/providerPlanMappings"
import { canonicalPlanKey, parsePlanIdentity, normalizeNetworkOrBiller } from "@/src/services/planNormalization"
import { updateVtuProviderConfig } from "@/src/services/config"
import { buildNombaAuthHeaders } from "@/src/services/providers/nomba-auth"

// Every sync function below calls a provider's HTTP API and expects
// JSON back. When a provider is down, the base URL is wrong, or the
// API key/auth is rejected, providers commonly respond with an HTML
// error/login page instead of JSON — calling res.json() directly on
// that throws a useless "Unexpected token '<', is not valid JSON"
// with no indication of what actually went wrong. This wrapper reads
// the body once, tries to parse it as JSON, and if that fails (or the
// HTTP status wasn't ok) throws a clear error naming the provider,
// endpoint, and status code instead — every call site below routes
// through this rather than `res.json()` directly.
async function parseJsonOrThrow(res: Response, providerLabel: string, endpointLabel: string): Promise<any> {
  const text = await res.text()
  let json: any
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    const snippet = text.slice(0, 200)
    throw new Error(
      `${providerLabel} ${endpointLabel} returned a non-JSON response (HTTP ${res.status}). ` +
        `This usually means a wrong base URL, an auth failure, or the provider is down. ` +
        `Response started with: ${snippet}`,
    )
  }
  if (!res.ok) {
    throw new Error(
      `${providerLabel} ${endpointLabel} returned HTTP ${res.status}: ${json?.message ?? json?.error ?? text.slice(0, 200)}`,
    )
  }
  return json
}

const NETWORK_LABEL: Record<string, string> = {
  MTN: "MTN",
  Glo: "Glo",
  Airtel: "Airtel",
  "9mobile": "9mobile",
  t2mobile: "9mobile",
  m_9mobile: "9mobile",
}

// Provider catalogs spell network names in their OWN casing ("GLO",
// "AIRTEL", "9MOBILE", "mtn", ...) while mappings/pricing rows must
// land under OUR canonical labels ("MTN"/"Glo"/"Airtel"/"9mobile") —
// the exact strings the buy pages request. Writing the provider's raw
// casing straight through is what produced the "only MTN shows plans"
// bug: NETWORK_LABEL's exact-case lookup matched "MTN" (already
// uppercase) but missed "GLO"/"AIRTEL"/"9MOBILE", so those networks'
// mappings and pricing_rules were filed under mislabeled keys the buy
// pages never query. Every sync write site must go through this:
//   1. exact-case alias hit ("t2mobile", "9mobile", ...) first, then
//   2. the punctuation/case-insensitive normalizer ("GLO"→"Glo",
//      "AIRTEL"→"Airtel", "9MOBILE"→"9mobile", "mtn"→"MTN",
//      "etisalat"→"9mobile"), falling back to the raw name only for
//      genuinely unknown billers (same behavior as before for those).
// Exported for the admin normalize-networks repair route, which re-labels
// mappings already stored under a mislabeled network in the live DB.
export function canonicalNetworkLabel(raw: string): string {
  const trimmed = String(raw ?? "").trim()
  if (!trimmed) return trimmed
  return NETWORK_LABEL[trimmed] ?? normalizeNetworkOrBiller(trimmed)
}

// A plan_code that is purely numeric (optionally with a decimal, e.g.
// "100", "750.01", "90000.03") is never a legitimate identifier — it's
// either a raw provider price or a raw numeric package ID that got
// written to the wrong field. Real plan_codes are slugs like
// "1gb-7day-cg" or "ck-100". Every sync function below must reject
// plan codes matching this shape rather than writing them, so this
// specific failure mode (junk rows breaking the Buy Data dropdown)
// can't recur even if a future provider has the same bad habit.
function isNumericJunkPlanCode(code: string): boolean {
  return /^\d+(\.\d+)?$/.test(code.trim())
}

// Turns a provider's human-readable plan name/label (e.g.
// "1GB - 7 Days (Awoof Data)") into a stable, URL-safe plan_code
// (e.g. "1gb-7-days-awoof-data"). Used whenever a provider's API
// exposes a name/label field alongside a raw numeric ID, so plan_code
// stores something meaningful instead of that raw ID or a price.
function slugifyPlanLabel(label: string): string {
  return label
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

// Turns a provider's raw plan label into OUR canonical plan_code via
// canonicalPlanKey() (see planNormalization.ts) — so "75mb-1day-gifting",
// "MTN/110MB/1Day", and "110mb-daily-plan-1-day-awoof-data" from
// different providers land on the same string when they're genuinely
// the same size+validity+category, instead of each provider's own
// phrasing creating an invisible-to-each-other duplicate plan. Falls
// back to the plain slugified label (never a canonical recomposition)
// when the label couldn't be confidently parsed, so an odd label never
// gets silently merged into the wrong plan — see planNormalization.ts's
// `confident` flag.
function canonicalizedPlanCode(label: string, networkOrBiller: string, serviceType: string): string {
  const { planCode } = canonicalPlanKey(label, networkOrBiller, serviceType)
  return planCode
}

// exam_pin's ONLY two valid logical plan codes — the exact strings the
// customer-facing Buy Exam PIN page hardcodes and filters on
// (app/(dashboard)/services/exam-pin/page.tsx), and the exact strings
// the purchase route validates (app/api/vtu/exam-pin/route.ts) and
// passes through as planCode. pricing_rules / provider_plan_mappings
// MUST be keyed on one of these two values for a synced exam_pin plan
// to ever be visible or purchasable — nothing else the customer page
// requests will ever match.
//
// Every provider names these two products differently in their own
// catalog text ("WAEC Registration PIN" vs "WAEC Result Checker PIN",
// "Result Checker" vs "Scratch Card", "DE"/"Direct Entry" for JAMB
// registration-style products, etc.) — this classifies a provider's
// raw label/description into our two canonical codes instead of
// storing the provider's own wording or numeric ID as plan_code (the
// previous bug: ClubKonnect stored PRODUCT_CODE, VTUGate stored
// product_code, neither of which is ever "registration" or
// "result_checker", so no synced row could ever match what the buy
// page asks for, no matter how many times reconcile ran).
//
// providerPlanId (stored separately) still carries the provider's own
// raw code/id and is what's actually sent at purchase time — see
// vtuRouter.ts's planCodeOverride / networkOrBillerOverride, which
// substitute providerPlanId back in right before calling the adapter.
// Remapping plan_code here to our logical value never touches that.
// The only exam boards the customer-facing Buy Exam PIN page offers
// (see EXAM_BODIES in app/(dashboard)/services/exam-pin/page.tsx).
// Used to detect which board a provider's row/label refers to when
// the provider doesn't give a clean separate field for it.
const EXAM_BOARDS = ["WAEC", "NECO", "JAMB", "NABTEB"]

// JAMB sells FOUR distinct real-world products where other boards only
// sell two (registration PIN / result-checker PIN): a bare UTME
// registration PIN, the same PIN bundled with a mock exam, a
// registration PIN explicitly WITHOUT a mock exam, and a mock-exam-only
// product with no registration at all. These are genuinely different
// things a customer buys, not price tiers of the same product, so they
// get their own logical codes (used only for JAMB; WAEC/NECO/NABTEB
// still classify as plain "registration"/"result_checker" below) rather
// than being forced into the single "registration" slot, which
// previously meant only one of the four could ever be mapped/sold at a
// time (see history above this function — "mock" used to be folded
// into "registration" outright, which let the cheapest of the three
// mock-adjacent products silently win the one "registration" slot).
export type ExamPinType =
  | "registration"
  | "registration_with_mock"
  | "registration_without_mock"
  | "mock_only"
  | "result_checker"

function classifyExamPinType(rawText: string): ExamPinType | null {
  const text = rawText.toLowerCase()

  // Result-checker / scratch-card wording — used AFTER the exam to
  // check results. Check this first: some labels contain both
  // "result" and "registration"-adjacent words (e.g. "WAEC Result
  // Checker (for registered candidates)"), and "result checker" is
  // the more specific, unambiguous signal.
  if (/result\s*-?checker|scratch\s*-?card|checker\s*pin|check\s*(your\s*)?result/.test(text)) {
    return "result_checker"
  }

  const hasMock = /\bmock\b/.test(text)
  const hasWithoutMock = /without\s*mock|no\s*mock|excl(uding|\.)?\s*mock/.test(text)
  const hasRegistrationWording = /registration|reg\s*-?pin|\bde\b|direct\s*entry|\butme\b/.test(text)

  // "UTME PIN (without mock)" is a DISTINCT, separately priced JAMB
  // product from the plain "UTME PIN" below (confirmed live:
  // ClubKonnect sells "UTME PIN" at ₦4,700 and "UTME PIN (without
  // mock)" at ₦7,200 as two separate catalog rows) — it must get its
  // own logical code rather than collapsing into "registration", or
  // one of the two silently overwrites the other's mapping row at
  // upsert time (same natural key), leaving only one JAMB price ever
  // configured no matter how many times sync runs.
  if (hasWithoutMock && hasRegistrationWording) {
    return "registration_without_mock"
  }

  // Mock-only products ("UTME (Mock Only)") — a mock exam only, no
  // registration at all. Must be checked before the "with mock" branch
  // below, since "UTME (Mock Only)" also matches \butme\b.
  if (hasMock && /\bonly\b/.test(text)) {
    return "mock_only"
  }

  // Registration bundled with a mock exam ("UTME PIN (with mock)") —
  // still a real registration PIN, just bundled, so it's priced/sold
  // separately from the bare registration PIN below.
  if (hasMock && hasRegistrationWording) {
    return "registration_with_mock"
  }

  // A bare "mock" mention with no registration wording and no "only"
  // (shouldn't normally occur, but if it does, there's no safe slot
  // for it — reject rather than guess).
  if (hasMock) {
    return null
  }

  // Registration / direct-entry wording — used to register for or
  // sit the exam. JAMB's registration-style products are often
  // labeled "DE" (Direct Entry), "UTME", or "Registration" rather
  // than the word "registration" itself. Plain "UTME PIN" (no mock
  // wording at all) lands here too — the bare registration PIN.
  if (hasRegistrationWording) {
    return "registration"
  }

  return null
}

interface ParsedPlan {
  network: string
  planId: string
  label: string
  priceNaira: number
}

// ClubKonnect's APIDatabundlePlansV2 returns a nested JSON object keyed
// by network name, each value an object/array of plan entries. Exact
// field names have varied across their doc revisions (DataPlan vs
// dataplan vs plan_id; Plan vs PackageName), so this reads several
// plausible aliases rather than assuming one fixed shape.
function parsePlansResponse(json: any): ParsedPlan[] {
  const out: ParsedPlan[] = []
  if (!json || typeof json !== "object") return out

  // ClubKonnect's real APIDatabundlePlansV2.asp response wraps every
  // network under a top-level "MOBILE_NETWORK" key, e.g.
  // { "MOBILE_NETWORK": { "MTN": [ { "ID":"01","PRODUCT":[...] } ], ... } }
  // — descend into it when present rather than treating MOBILE_NETWORK
  // itself as a network (which previously matched nothing and made
  // every sync silently return 0 plans regardless of credentials).
  const networksRoot = json.MOBILE_NETWORK && typeof json.MOBILE_NETWORK === "object" ? json.MOBILE_NETWORK : json

  for (const [networkKey, entries] of Object.entries(networksRoot)) {
    // ClubKonnect keys networks UPPERCASE ("MTN"/"GLO"/"AIRTEL"/"9MOBILE")
    // — map to the canonical label so only-MTN-visible plans can't happen.
    const network = canonicalNetworkLabel(networkKey)
    // Each network's value is an array of one object like
    // { "ID": "01", "PRODUCT": [ {...}, {...} ] } — flatten out the
    // PRODUCT arrays rather than treating the wrapper objects
    // themselves as plan entries.
    const wrappers = Array.isArray(entries) ? entries : Object.values(entries ?? {})
    const list = (wrappers as any[]).flatMap((w) =>
      w && typeof w === "object" && Array.isArray(w.PRODUCT) ? w.PRODUCT : Array.isArray(w) ? w : [w],
    )
    for (const entry of list as any[]) {
      if (!entry || typeof entry !== "object") continue
      // Real field names are PRODUCT_ID / PRODUCT_NAME / PRODUCT_AMOUNT
      // (see APIDatabundlePlansV2.asp sample response); the older
      // DataPlan/Plan/Price aliases are kept as fallbacks in case a
      // different ClubKonnect endpoint/version uses them.
      const planId = String(
        entry.PRODUCT_ID ?? entry.DataPlan ?? entry.dataplan ?? entry.plan_id ?? entry.PlanId ?? entry.id ?? "",
      )
      const label = String(
        entry.PRODUCT_NAME ?? entry.Plan ?? entry.PackageName ?? entry.plan ?? entry.name ?? entry.Description ?? "",
      )
      const priceRaw = entry.PRODUCT_AMOUNT ?? entry.Price ?? entry.price ?? entry.Amount ?? entry.amount
      const priceNaira = typeof priceRaw === "string" ? parseFloat(priceRaw.replace(/[^0-9.]/g, "")) : Number(priceRaw)
      if (planId && !Number.isNaN(priceNaira)) {
        out.push({ network, planId, label, priceNaira })
      }
    }
  }
  return out
}

export interface PlanSyncResult {
  fetched: number
  created: number
  updated: number
  skipped: number
  // How many stale provider_plan_mappings rows this run permanently
  // deleted (plans the provider's catalog no longer lists). Every sync
  // reports it, so the admin UI can show "N removed" immediately after
  // a sync completes.
  deleted: number
  // Only set by syncInlomaxPlans — how many network -> serviceID
  // entries were written to credentials.airtimeServiceIds. Not part
  // of fetched/created/updated/skipped since those count
  // provider_plan_mappings rows, and airtime writes no rows there.
  airtimeServiceIdsSynced?: number
}

export async function syncClubkonnectDataPlans(
  adminUserId: string,
  credentials: { userId?: string; baseUrl?: string } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const baseUrl = credentials.baseUrl || process.env.CLUBKONNECT_BASE_URL || "https://www.nellobytesystems.com"
  const userId = credentials.userId || process.env.CLUBKONNECT_USERID || ""

  const res = await fetchWithRetry(
    `${baseUrl}/APIDatabundlePlansV2.asp?UserID=${encodeURIComponent(userId)}`,
    { method: "GET" },
    { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
  )
  const json = await parseJsonOrThrow(res, "ClubKonnect", "APIDatabundlePlansV2")
  const plans = parsePlansResponse(json)

  let created = 0
  let updated = 0
  let skipped = 0
  // Natural keys (networkOrBiller\0planCode) written by THIS run — what
  // prunePlanMappings keeps. This endpoint is a single full-catalog fetch
  // (every network in one response), so anything under ("data",
  // "clubkonnect") not seen here is a plan ClubKonnect no longer offers.
  const keptKeys = new Set<string>()

  for (const plan of plans) {
    const costKobo = Math.round(plan.priceNaira * 100)
    if (costKobo <= 0) {
      skipped++
      continue
    }
    // Prefer a slug derived from the plan's real name/label
    // (PRODUCT_NAME etc, already parsed above) so plan_code is a
    // stable human-readable identifier. Only fall back to the raw
    // numeric PRODUCT_ID — prefixed so it's visually distinguishable
    // from a price — when ClubKonnect genuinely sent no usable label.
    const planCode = plan.label ? canonicalizedPlanCode(plan.label, plan.network, "data") : `ck-${plan.planId}`
    if (isNumericJunkPlanCode(planCode)) {
      skipped++
      continue
    }
    const existing = await findMappingByNaturalKey("data", plan.network, planCode, "clubkonnect", nativeDB)
    await upsertPlanMapping(
      {
        id: existing?.id,
        serviceType: "data",
        networkOrBiller: plan.network,
        planCode,
        providerKey: "clubkonnect",
        providerPlanId: plan.planId,
        providerCostKobo: costKobo,
        providerPlanLabel: plan.label || null,
      },
      adminUserId,
      nativeDB,
    )
    if (existing) updated++
    else created++
    keptKeys.add(`${plan.network}\u0000${planCode}`)
  }

  // Same permanent-delete-of-stale-rows behavior syncNombaDataPlans uses:
  // plans absent from this full-catalog fetch stop existing in the DB.
  const deleted = await prunePlanMappings("data", "clubkonnect", keptKeys, nativeDB)

  return { fetched: plans.length, created, updated, skipped, deleted }
}

// ClubKonnect Cable TV plan sync. APICableTVPackagesV2.asp is a
// genuine no-auth, list-everything catalog (confirmed live) shaped
// like { TV_ID: { DStv: [ { ID, PRODUCT: [ { PACKAGE_ID,
// PACKAGE_NAME, PACKAGE_AMOUNT, PRODUCT_DISCOUNT_AMOUNT, ... } ] } ],
// GOtv: [...], Startimes: [...], Showmax: [...] } }. Each package's
// PRODUCT_DISCOUNT_AMOUNT is ClubKonnect's own authoritative
// charge-to-you price (face value less their fixed provider-wide
// discount), so that — not PACKAGE_AMOUNT (the customer-facing face
// value) — is what gets stored as provider_cost_kobo, same convention
// every other provider's sync uses (the wholesale cost, not the
// retail price the platform will charge).
//
// TV_ID's top-level keys (DStv/GOtv/Startimes/Showmax) are normalized
// to the biller labels this codebase already uses elsewhere (DSTV,
// GOtv, StarTimes) via CABLE_BILLER_LABEL below — Showmax has no
// existing biller convention in this codebase (clubkonnect.ts's
// purchase() only handles cable via req.networkOrBiller.toLowerCase()
// as CableTV, so "Showmax" would work fine as a biller value too) and
// is passed through as-is; add it to the admin page's biller picker if
// you want it selectable there.
const CABLE_BILLER_LABEL: Record<string, string> = {
  DStv: "DSTV",
  GOtv: "GOtv",
  Startimes: "StarTimes",
  Showmax: "Showmax",
}

// ClubKonnect's TV_ID.Showmax group has been observed live carrying
// StarTimes packages under StarTimes-only vocabulary — e.g.
// "Basic (Antenna) - 4,000 Naira - 1 Month", "Nova (Dish) - 2100
// Naira - 1 Month". "(Dish)"/"(Antenna)" delivery tags and StarTimes
// tier names (Basic/Classic/Nova/Smart/Super/Uni-1/Uni-2/Special/
// Global/Chinese — see CABLE_TIER_PATTERNS.StarTimes in
// planNormalization.ts) never appear in a genuine Showmax label
// (Mobile/Standard/Pro, no receiver-hardware distinction), so a
// PACKAGE_NAME that confidently parses as a StarTimes tier under the
// "Showmax" key is almost certainly mis-nested by ClubKonnect's own
// catalog, not a real Showmax product — reroute it to StarTimes
// rather than filing it where it can never merge with the real
// StarTimes rows synced from the same catalog. Only fires for the
// Showmax key specifically; DStv/GOtv/Startimes groups are trusted
// as-is since no equivalent mislabeling has been observed for them.
function correctedCableBiller(tvKey: string, packageName: string): string {
  const biller = CABLE_BILLER_LABEL[tvKey] ?? tvKey
  if (biller !== "Showmax") return biller
  const parsed = parsePlanIdentity(packageName, "StarTimes", "cable")
  if (parsed.confident && (parsed.cableTier !== null || parsed.cableDelivery !== null)) {
    return "StarTimes"
  }
  return biller
}

export async function syncClubkonnectCablePlans(
  adminUserId: string,
  credentials: { userId?: string; baseUrl?: string } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const baseUrl = credentials.baseUrl || process.env.CLUBKONNECT_BASE_URL || "https://www.nellobytesystems.com"
  const userId = credentials.userId || process.env.CLUBKONNECT_USERID || ""

  const res = await fetchWithRetry(
    `${baseUrl}/APICableTVPackagesV2.asp?UserID=${encodeURIComponent(userId)}`,
    { method: "GET" },
    { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
  )
  const json = await parseJsonOrThrow(res, "ClubKonnect", "APICableTVPackagesV2")
  const tvRoot = json?.TV_ID && typeof json.TV_ID === "object" ? json.TV_ID : {}

  let fetched = 0
  let created = 0
  let updated = 0
  let skipped = 0
  // APICableTVPackagesV2 returns every biller (DStv/GOtv/Startimes/
  // Showmax) in one response — a full catalog, so stale mappings across
  // ALL billers can be pruned in one pass. Showmax entries that are
  // actually mis-nested StarTimes packages (see correctedCableBiller)
  // are written under StarTimes, so the kept keys stay correct.
  const keptKeys = new Set<string>()

  for (const [tvKey, wrappers] of Object.entries(tvRoot)) {
    const wrapperList = Array.isArray(wrappers) ? wrappers : [wrappers]
    const products = (wrapperList as any[]).flatMap((w) =>
      w && typeof w === "object" && Array.isArray(w.PRODUCT) ? w.PRODUCT : [],
    )

    for (const pkg of products) {
      fetched++
      const planId = String(pkg?.PACKAGE_ID ?? "")
      const costNaira = Number(pkg?.PRODUCT_DISCOUNT_AMOUNT ?? pkg?.PACKAGE_AMOUNT)
      const costKobo = Math.round(costNaira * 100)
      if (!planId || Number.isNaN(costKobo) || costKobo <= 0) {
        skipped++
        continue
      }
      // Resolved per-package, not per-group: ClubKonnect's "Showmax"
      // key has been observed mixing genuine Showmax packages with
      // mis-nested StarTimes ones (see correctedCableBiller above),
      // so every package name is checked individually rather than
      // trusting the tvKey for the whole group.
      const biller = correctedCableBiller(tvKey, String(pkg?.PACKAGE_NAME ?? ""))
      const planCode = pkg?.PACKAGE_NAME
        ? canonicalizedPlanCode(String(pkg.PACKAGE_NAME), biller, "cable")
        : `ck-${planId}`
      if (isNumericJunkPlanCode(planCode)) {
        skipped++
        continue
      }
      const existing = await findMappingByNaturalKey("cable", biller, planCode, "clubkonnect", nativeDB)
      await upsertPlanMapping(
        {
          id: existing?.id,
          serviceType: "cable",
          networkOrBiller: biller,
          planCode,
          providerKey: "clubkonnect",
          providerPlanId: planId,
          providerCostKobo: costKobo,
          providerPlanLabel: pkg?.PACKAGE_NAME ?? null,
        },
        adminUserId,
        nativeDB,
      )
      if (existing) updated++
      else created++
      keptKeys.add(`${biller}\u0000${planCode}`)
    }
  }

  // Plans absent from this full-catalog fetch (any biller) are deleted —
  // same convention as syncNombaCablePlans.
  const deleted = await prunePlanMappings("cable", "clubkonnect", keptKeys, nativeDB)

  return { fetched, created, updated, skipped, deleted }
}

// ClubKonnect exam pin (WAEC/JAMB) price sync. APIWAECPackagesV2.asp
// and APIJAMBPackagesV2.asp are genuine no-auth catalog endpoints —
// confirmed live — shaped identically: { EXAM_TYPE: [ { PRODUCT_CODE,
// PRODUCT_DESCRIPTION, PRODUCT_AMOUNT } ] }. PRODUCT_AMOUNT is
// ClubKonnect's own price in naira (no separate discount field the
// way cable has — exam pins are sold at face value), so it maps
// straight to provider_cost_kobo like data bundle prices do.
//
// networkOrBiller is stored as "WAEC" / "JAMB" to match
// clubkonnect.ts's own convention (req.networkOrBiller selects which
// of the two underlying .asp endpoints purchase() calls), and
// planCode carries the PRODUCT_CODE (ExamType) value the adapter
// sends straight through as req.planCode.
//
// Note observed live: WAEC's packages endpoint returned real data
// even with a placeholder UserID; JAMB's returned an empty EXAM_TYPE
// array under the same placeholder — JAMB's catalog may be
// account-gated, so a real ClubKonnect UserID/APIKey configured on
// the Providers page is worth trying if this reports 0 fetched for
// JAMB specifically. The parsing logic is identical either way.
export async function syncClubkonnectExamPinPrices(
  adminUserId: string,
  credentials: { userId?: string; baseUrl?: string } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const baseUrl = credentials.baseUrl || process.env.CLUBKONNECT_BASE_URL || "https://www.nellobytesystems.com"
  const userId = credentials.userId || process.env.CLUBKONNECT_USERID || ""

  let fetched = 0
  let created = 0
  let updated = 0
  let skipped = 0
  // Total stale rows removed across BOTH boards (WAEC + JAMB) — the
  // per-board prunes below each add their count here so the caller
  // sees one number.
  let deleted = 0

  const examEndpoints: { examBoard: string; path: string }[] = [
    { examBoard: "WAEC", path: "/APIWAECPackagesV2.asp" },
    { examBoard: "JAMB", path: "/APIJAMBPackagesV2.asp" },
  ]

  for (const { examBoard, path } of examEndpoints) {
    const res = await fetchWithRetry(
      `${baseUrl}${path}?UserID=${encodeURIComponent(userId)}`,
      { method: "GET" },
      { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
    )
    const json = await parseJsonOrThrow(res, "ClubKonnect", path)
    const products: any[] = Array.isArray(json?.EXAM_TYPE) ? json.EXAM_TYPE : []
    // Per-board kept keys: WAEC and JAMB come from independent endpoints
    // that can fail or be account-gated independently (JAMB has been
    // observed returning an empty EXAM_TYPE array), so pruning happens
    // per board below instead of across the whole service type — an
    // empty response for one board can never delete the other's rows.
    const boardKeptKeys = new Set<string>()

    for (const product of products) {
      fetched++
      const examType = String(product?.PRODUCT_CODE ?? "")
      const costNaira = Number(product?.PRODUCT_AMOUNT)
      const costKobo = Math.round(costNaira * 100)
      if (!examType || Number.isNaN(costKobo) || costKobo <= 0 || isNumericJunkPlanCode(examType)) {
        skipped++
        continue
      }
      // plan_code must be OUR logical pin type ("registration" /
      // "result_checker"), not ClubKonnect's own PRODUCT_CODE — see
      // classifyExamPinType. Classify from PRODUCT_DESCRIPTION (falls
      // back to the code itself if description is missing); an
      // unrecognized product is skipped rather than stored under a
      // plan_code the buy page can never request.
      const examPinType = classifyExamPinType(String(product?.PRODUCT_DESCRIPTION ?? examType))
      if (!examPinType) {
        skipped++
        continue
      }
      const existing = await findMappingByNaturalKey("exam_pin", examBoard, examPinType, "clubkonnect", nativeDB)
      await upsertPlanMapping(
        {
          id: existing?.id,
          serviceType: "exam_pin",
          networkOrBiller: examBoard,
          planCode: examPinType,
          providerKey: "clubkonnect",
          providerPlanId: examType,
          providerCostKobo: costKobo,
          providerPlanLabel: product?.PRODUCT_DESCRIPTION ?? null,
        },
        adminUserId,
        nativeDB,
      )
      if (existing) updated++
      else created++
      // prunePlanMappingsForBiller expects BARE plan codes (it already
      // scopes its own query to this serviceType+providerKey+network),
      // not the "network\u0000planCode" composite key other prune
      // call sites use. Adding the board prefix here made every
      // freshly-written row's key fail to match on the very next
      // comparison, so prune deleted everything the loop above just
      // created or updated in the same run (the "5 new, 5 removed"
      // symptom with 0 mappings ever surviving).
      boardKeptKeys.add(examPinType)
    }

    // Only THIS board's stale rows are removed; the empty-set guard in
    // prunePlanMappingsForBiller skips a gated/empty response entirely.
    deleted += await prunePlanMappingsForBiller("exam_pin", "clubkonnect", examBoard, boardKeptKeys, nativeDB)
  }

  return { fetched, created, updated, skipped, deleted }
}

// ClubKonnect ePIN (network recharge-card PINs) pricing sync.
//
// Unlike data/cable/exam_pin, ClubKonnect has NO no-auth catalog
// endpoint for ePIN face values — see the top-of-file note above
// syncClubkonnectDataPlans: "Airtime pricing on ClubKonnect is a flat
// percentage discount off face value, not a per-item plan catalog."
// ePIN (APIEPINV1.asp) is the same product family as that airtime
// discount (ClubKonnect's own docs list ePIN right alongside airtime
// top-up, both off the same discount schedule), so there is no JSON
// price list to fetch — only a discount percentage, configured by the
// admin, applied to each of the three fixed face values the buy page
// already validates (100/200/500 — see VALID_DENOMINATIONS in
// app/api/vtu/epin/route.ts).
//
// The discount percentage lives in ClubKonnect's own
// vtu_provider_configs.credentials_json, under epinDiscountPercent (a
// plain admin-set number, e.g. 3 for "3% off face value" — NOT basis
// points, to keep this one field simple to hand-edit from the
// Providers admin page; pricing_policies' basis-point fields are a
// separate layer applied on TOP of this by reconcilePricingFromMappings,
// same as every other service). An optional per-network override map
// (epinDiscountPercentByNetwork) lets an admin set e.g. a different
// MTN vs Airtel discount if ClubKonnect ever quotes one — falls back
// to the flat epinDiscountPercent when absent for a given network.
//
// providerCostKobo = faceValueKobo * (1 - discountPercent/100), i.e.
// what ClubKonnect actually charges this account per PIN — the same
// "their charge-to-you cost, not the face value" convention every
// other sync in this file uses (see syncClubkonnectCablePlans's
// PRODUCT_DISCOUNT_AMOUNT note above). With no discount configured
// yet (fresh install, admin hasn't set one), this defaults to 0% so
// nothing is silently created at face value pretending to be a real
// cost — rows ARE still written (face value = cost) so the plan
// becomes visible/orderable immediately, but admins should set the
// real discount on the Providers page before relying on the price.
const EPIN_FACE_VALUES_NAIRA = [100, 200, 500] as const
const EPIN_NETWORKS = ["MTN", "Glo", "Airtel", "9mobile"] as const

// epinDiscountPercentByNetwork is saved from the Providers admin page
// as a plain text field (same convention as VTUGate's serviceIds —
// see resolveServiceId in vtugate.ts), so it always arrives here as a
// raw credentials_json string like '{"MTN":3,"Airtel":2.5}', never as
// an already-parsed object. Malformed/empty JSON (unset field) falls
// back to {} rather than throwing, same as resolveServiceId's catch.
function parseEpinDiscountByNetwork(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "string") return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

export async function syncClubkonnectEpinPrices(
  adminUserId: string,
  credentials: {
    epinDiscountPercent?: string | number
    epinDiscountPercentByNetwork?: string
  } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const flatDiscount = Number(credentials.epinDiscountPercent ?? 0) || 0
  const perNetwork = parseEpinDiscountByNetwork(credentials.epinDiscountPercentByNetwork)

  let created = 0
  let updated = 0
  let skipped = 0
  const keptKeys = new Set<string>()

  for (const network of EPIN_NETWORKS) {
    const discountPercent = Number(perNetwork[network] ?? flatDiscount)
    for (const faceValueNaira of EPIN_FACE_VALUES_NAIRA) {
      const planCode = String(faceValueNaira)
      const faceValueKobo = faceValueNaira * 100
      const costKobo = Math.round(faceValueKobo * (1 - discountPercent / 100))
      if (costKobo <= 0) {
        skipped++
        continue
      }
      const existing = await findMappingByNaturalKey("epin", network, planCode, "clubkonnect", nativeDB)
      await upsertPlanMapping(
        {
          id: existing?.id,
          serviceType: "epin",
          networkOrBiller: network,
          planCode,
          providerKey: "clubkonnect",
          providerPlanId: planCode,
          providerCostKobo: costKobo,
          providerPlanLabel: `${network} ₦${faceValueNaira} ePIN`,
        },
        adminUserId,
        nativeDB,
      )
      if (existing) updated++
      else created++
      keptKeys.add(`${network}\u0000${planCode}`)
    }
  }

  // Fixed 4 networks × 3 denominations is the whole catalog every
  // run — same full-catalog-prune reasoning as syncClubkonnectDataPlans.
  const deleted = await prunePlanMappings("epin", "clubkonnect", keptKeys, nativeDB)

  return { fetched: EPIN_NETWORKS.length * EPIN_FACE_VALUES_NAIRA.length, created, updated, skipped, deleted }
}

// VTU.ng ePIN pricing sync — same shape as syncClubkonnectEpinPrices
// above, for the same underlying reason: VTU.ng's public API (see
// vtung.ts's docstring) offers ePIN purchase (POST /api/v2/epins) but
// no documented catalog/price-list endpoint for it, and only accepts
// the same three fixed denominations (VALID_EPIN_VALUES in vtung.ts:
// 100/200/500). VTU.ng was, until now, the ONLY registered adapter
// with a real epin price source missing entirely (ClubKonnect at
// least had its purchase path wired even without a sync) — without a
// provider_plan_mappings row here, VTU.ng could never be picked by the
// router for epin at all, cheapest-first or otherwise.
//
// credentials.epinDiscountPercent/epinDiscountPercentByNetwork are
// stored the same way as ClubKonnect's — in VTU.ng's own
// vtu_provider_configs.credentials_json — kept as a SEPARATE field
// from ClubKonnect's so the two providers' discounts can be set
// independently (they are different accounts with different rates).
export async function syncVtungEpinPrices(
  adminUserId: string,
  credentials: {
    epinDiscountPercent?: string | number
    epinDiscountPercentByNetwork?: string
  } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const flatDiscount = Number(credentials.epinDiscountPercent ?? 0) || 0
  const perNetwork = parseEpinDiscountByNetwork(credentials.epinDiscountPercentByNetwork)

  let created = 0
  let updated = 0
  let skipped = 0
  const keptKeys = new Set<string>()

  for (const network of EPIN_NETWORKS) {
    const discountPercent = Number(perNetwork[network] ?? flatDiscount)
    for (const faceValueNaira of EPIN_FACE_VALUES_NAIRA) {
      const planCode = String(faceValueNaira)
      const faceValueKobo = faceValueNaira * 100
      const costKobo = Math.round(faceValueKobo * (1 - discountPercent / 100))
      if (costKobo <= 0) {
        skipped++
        continue
      }
      const existing = await findMappingByNaturalKey("epin", network, planCode, "vtung", nativeDB)
      await upsertPlanMapping(
        {
          id: existing?.id,
          serviceType: "epin",
          networkOrBiller: network,
          planCode,
          providerKey: "vtung",
          providerPlanId: planCode,
          providerCostKobo: costKobo,
          providerPlanLabel: `${network} ₦${faceValueNaira} ePIN`,
        },
        adminUserId,
        nativeDB,
      )
      if (existing) updated++
      else created++
      keptKeys.add(`${network}\u0000${planCode}`)
    }
  }

  const deleted = await prunePlanMappings("epin", "vtung", keptKeys, nativeDB)

  return { fetched: EPIN_NETWORKS.length * EPIN_FACE_VALUES_NAIRA.length, created, updated, skipped, deleted }
}

// ClubKonnect betting company catalog sync.
//
// GET /APIBettingTypeV2.asp is a genuine no-auth (UserID-only) catalog
// endpoint — confirmed LIVE against the real response, not assumed from
// docs. The actual shape is:
//   { "BETTING_COMPANY": [ { "PRODUCT_CODE": "prd-sporty-bet",
//     "PRODUCT_NAME": "Sporty Bet", "DISCOUNT_AMOUNT": "0.9995",
//     "DISCOUNT": "0.05%", "MINAMOUNT": 100, "MAXAMOUNT": 5000 }, ... ] }
// — the same PRODUCT_CODE/PRODUCT_NAME vocabulary the WAEC/JAMB catalog
// endpoints use, NOT the BettingCompanyID/BettingCompanyName pair an
// earlier read of the docs guessed (those fields do not exist in the
// live response; aliases are still accepted defensively below in case a
// future doc revision renames them).
//
// Betting is a flexible-amount service: there is no per-plan price list
// (just a flat 0.05% provider discount) and no planCode, so unlike
// data/cable/exam_pin this sync writes NO provider_plan_mappings rows
// and nothing to reconcile into pricing_rules. What the purchase adapter
// actually needs is the display-name -> BettingCompany-code map
// (e.g. "Sporty Bet" -> "prd-sporty-bet", "Bet9ja" -> "BET9JA"), stored
// as credentials.clubkonnectBettingCodes on the clubkonnect provider row
// (merged via updateVtuProviderConfig, never touching the admin's
// UserID/APIKey/baseUrl) — the same pattern as mySubwallet's
// bettingBillerIds / resolveBettingId(). resolveClubkonnectBettingCode()
// in clubkonnect.ts matches keys case-insensitively with punctuation
// stripped, so "Sporty Bet" (their catalog name) and "SportyBet" (the
// UI label) land on the same lookup key.
//
// Also noted live (surfaced here for the admin, not enforced in code —
// mySubwallet has no such cap and remains the fallback for amounts
// outside it): ClubKonnect rejects betting funding outside
// MINAMOUNT 100 / MAXAMOUNT 5000 naira per transaction.
export interface ClubkonnectBettingSyncResult extends PlanSyncResult {
  // How many display-name -> BettingCompany-code entries were written to
  // credentials.clubkonnectBettingCodes. Not part of created/updated
  // since those count provider_plan_mappings rows, and betting writes none.
  bettingCodesSynced?: number
}

export async function syncClubkonnectBetting(
  adminUserId: string,
  credentials: { userId?: string; baseUrl?: string } = {},
  nativeDB?: any,
): Promise<ClubkonnectBettingSyncResult> {
  const baseUrl = credentials.baseUrl || process.env.CLUBKONNECT_BASE_URL || "https://www.nellobytesystems.com"
  const userId = credentials.userId || process.env.CLUBKONNECT_USERID || ""

  const res = await fetchWithRetry(
    `${baseUrl}/APIBettingTypeV2.asp?UserID=${encodeURIComponent(userId)}`,
    { method: "GET" },
    { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
  )
  const json = await parseJsonOrThrow(res, "ClubKonnect", "APIBettingTypeV2")

  // Live shape is { BETTING_COMPANY: [...] }; accept a bare top-level
  // array and the guessed BettingCompanies key defensively.
  const companies: any[] = Array.isArray(json?.BETTING_COMPANY)
    ? json.BETTING_COMPANY
    : Array.isArray(json?.BettingCompanies)
      ? json.BettingCompanies
      : Array.isArray(json)
        ? json
        : []

  let fetched = 0
  let skipped = 0
  const bettingCodes: Record<string, string> = {}
  for (const company of companies) {
    fetched++
    const code = String(company?.PRODUCT_CODE ?? company?.BettingCompanyID ?? company?.BettingCompanyId ?? "")
    const name = String(company?.PRODUCT_NAME ?? company?.BettingCompanyName ?? company?.BettingCompany ?? "")
    if (!code || !name) {
      skipped++
      continue
    }
    // Keyed by the display name exactly as their catalog spells it; the
    // adapter's punctuation-stripped, case-insensitive match does the rest.
    bettingCodes[name] = code
  }

  // Same merge-and-never-wipe convention as syncMySubwalletPlans's
  // credential maps: an empty/failed catalog writes nothing rather than
  // clearing what a previous sync stored. Stale codes for companies
  // ClubKonnect has since dropped stay behind on re-sync — harmless
  // (resolving one would only fail at purchase time and fall through to
  // the next provider), and the next full re-sync after they reappear
  // refreshes them.
  if (Object.keys(bettingCodes).length > 0) {
    await updateVtuProviderConfig(
      "clubkonnect",
      { credentials: { clubkonnectBettingCodes: JSON.stringify(bettingCodes) } },
      adminUserId,
      nativeDB,
    )
  }

  return {
    fetched,
    created: 0,
    updated: 0,
    skipped,
    deleted: 0,
    bettingCodesSynced: Object.keys(bettingCodes).length,
  }
}

// --- CheapDataHub ---------------------------------------------------
//
// Verified against live docs: https://www.cheapdatahub.ng/api_documentation/
//
// Only exam pins have a genuine JSON catalog endpoint —
// GET /api/v1/resellers/exam-pin/products/, authenticated with the
// same Bearer key cheapdatahub.ts uses for purchases. Confirmed from
// the docs page directly (not assumed): "GET
// /api/v1/resellers/exam-pin/products/ returns active exam PIN
// products and pricing."
//
// Data bundle and cable TV plan IDs are NOT behind a JSON API at all —
// CheapDataHub's own docs point integrators to a human-facing HTML
// page (https://www.cheapdatahub.ng/api/plan-ids/) with a searchable
// table (Network / Service / Plan Name / Plan ID / Price columns) and
// client-side filter dropdowns, not a REST endpoint. There is no
// documented GET that returns that table as JSON. Scraping the HTML
// table would work today but is fragile (breaks silently the moment
// their markup changes, with no contract to catch it) and isn't the
// pattern any other sync in this file uses, so — same as VTUGate
// cable and ClubKonnect electricity — data and cable plan IDs for
// CheapDataHub stay manually entered in Provider Plan Mappings for
// now. If CheapDataHub later publishes a real JSON endpoint for
// these, add syncCheapdatahubDataPlans / syncCheapdatahubCablePlans
// here following the same shape as syncCheapdatahubExamPinPrices
// below.
export async function syncCheapdatahubExamPinPrices(
  adminUserId: string,
  credentials: { apiKey?: string; baseUrl?: string } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const baseUrl =
    credentials.baseUrl || process.env.CHEAPDATAHUB_BASE_URL || "https://www.cheapdatahub.ng/api/v1/resellers"
  const apiKey = credentials.apiKey || process.env.CHEAPDATAHUB_API_KEY
  if (!apiKey) throw new Error("CheapDataHub API key not configured")

  const res = await fetchWithRetry(
    `${baseUrl}/exam-pin/products/`,
    { method: "GET", headers: { Authorization: `Bearer ${apiKey}` } },
    { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
  )
  const json = await parseJsonOrThrow(res, "CheapDataHub", "exam-pin/products")
  // Exact field names aren't pinned down by the public docs sample
  // (only the purchase response shape is shown there), so this reads
  // several plausible aliases per field — same defensive approach
  // cheapdatahub.ts's own extractDeliveredData already uses for this
  // provider, since its response field names generally aren't fixed
  // by public docs the way VTpass's are.
  const products: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : []

  let fetched = 0
  let created = 0
  let updated = 0
  let skipped = 0
  // One call returns the entire exam-pin catalog, so anything under
  // ("exam_pin", "cheapdatahub") not seen here is stale and gets pruned
  // below (the empty-set guard inside prunePlanMappings keeps a
  // suspicious empty response from wiping everything).
  const keptKeys = new Set<string>()

  for (const product of products) {
    fetched++
    const productId = String(product?.id ?? product?.product_id ?? "")
    const examBoard = String(product?.exam_name ?? product?.exam_type ?? product?.name ?? "").toUpperCase()
    const costNaira = Number(product?.price ?? product?.amount ?? product?.cost)
    const costKobo = Math.round(costNaira * 100)
    if (!productId || !examBoard || Number.isNaN(costKobo) || costKobo <= 0) {
      skipped++
      continue
    }
    const rawLabel = product?.description ?? product?.product_name ?? ""
    // plan_code must be OUR logical pin type ("registration" /
    // "result_checker") — see classifyExamPinType. Previously ran
    // through canonicalizedPlanCode (a size/validity-aware slugifier
    // meant for data/cable), which for exam_pin just falls through to
    // a cleaned slug of the raw label — never matching what the buy
    // page requests. Classify from whatever label text is available;
    // an unrecognized product is skipped rather than stored under a
    // plan_code that can never be looked up.
    const labelForClassification = String(rawLabel || examBoard)
    const examPinType = classifyExamPinType(labelForClassification)
    if (!examPinType) {
      skipped++
      continue
    }
    const existing = await findMappingByNaturalKey("exam_pin", examBoard, examPinType, "cheapdatahub", nativeDB)
    await upsertPlanMapping(
      {
        id: existing?.id,
        serviceType: "exam_pin",
        networkOrBiller: examBoard,
        planCode: examPinType,
        providerKey: "cheapdatahub",
        providerPlanId: productId,
        providerCostKobo: costKobo,
        providerPlanLabel: rawLabel || null,
      },
      adminUserId,
      nativeDB,
    )
    if (existing) updated++
    else created++
    keptKeys.add(`${examBoard}\u0000${examPinType}`)
  }

  // Same permanent-delete-of-stale-rows behavior as the other
  // full-catalog syncs.
  const deleted = await prunePlanMappings("exam_pin", "cheapdatahub", keptKeys, nativeDB)

  return { fetched, created, updated, skipped, deleted }
}

// --- VTUGate ------------------------------------------------------
//
// VTUGate has a genuine, authenticated JSON equivalent of the same
// idea: POST /api/v1/fetchdataplans returns { code, name, price,
// network_name, service_id, size_mb, validity_days } per plan — but
// unlike ClubKonnect's flat "?UserID=" no-auth lookup, this needs (1)
// a Bearer API key and (2) a service_id per network, which VTUGate
// only exposes via POST /api/v1/fetchallservices (service_type:
// "data") — so this is a two-step sync: discover each network's
// service_id, then fetch that network's plan catalog.
//
// "price" in fetchdataplans is already VTUGate's own charge to this
// account (their wholesale + your configured commission if any) in
// naira, same unit as ClubKonnect's Price field — so it maps to
// provider_cost_kobo the same way.
//
// code (not service_id) is what Buy Data actually needs alongside
// service_id per VTUGate's docs — both are stored: providerPlanId
// carries `${service_id}:${code}` so the purchase-time lookup has
// everything it needs from one mapping row without a second table.

async function vtugateFetchAllDataServiceIds(
  baseUrl: string,
  apiKey: string,
): Promise<Record<string, number>> {
  const res = await fetchWithRetry(
    `${baseUrl}/fetchallservices`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Bearer ${apiKey}`,
      },
      body: new URLSearchParams(),
    },
    { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
  )
  const json = await parseJsonOrThrow(res, "VTUGate", "fetchallservices")
  const rows: any[] = Array.isArray(json?.data) ? json.data : []
  const byNetwork: Record<string, number> = {}
  for (const row of rows) {
    if (row?.service_type === "data" && row?.network_name && row?.service_id) {
      // Prefer the first service_id seen per network — later duplicate
      // rows (e.g. a second provider's mapping for the same network)
      // are skipped rather than overwriting the first.
      const key = String(row.network_name).toUpperCase()
      if (!(key in byNetwork)) byNetwork[key] = Number(row.service_id)
    }
  }
  return byNetwork
}

export async function syncVtugateDataPlans(
  adminUserId: string,
  credentials: { apiKey?: string; baseUrl?: string } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const baseUrl = credentials.baseUrl || process.env.VTUGATE_BASE_URL || "https://api.vtugate.com/api/v1"
  const apiKey = credentials.apiKey || process.env.VTUGATE_API_KEY
  if (!apiKey) throw new Error("VTUGate API key not configured")

  const serviceIdsByNetwork = await vtugateFetchAllDataServiceIds(baseUrl, apiKey)

  let fetched = 0
  let created = 0
  let updated = 0
  let skipped = 0
  // fetchallservices + per-network fetchdataplans covers every network
  // VTUGate offers — a full catalog, so stale rows for ALL networks can
  // be pruned in one pass at the end.
  const keptKeys = new Set<string>()

  // serviceIdsByNetwork's keys are UPPERCASED network names (see
  // vtugateFetchAllDataServiceIds above) — "MTN" happens to already be
  // the canonical label, but "GLO"/"AIRTEL"/"9MOBILE" are not, and
  // writing them straight through is exactly what filed those networks'
  // mappings+prices under keys the buy pages never query (the "only
  // MTN shows plans" bug). Canonicalize before any write.
  for (const [rawNetwork, serviceId] of Object.entries(serviceIdsByNetwork)) {
    const network = canonicalNetworkLabel(rawNetwork)
    const res = await fetchWithRetry(
      `${baseUrl}/fetchdataplans`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Bearer ${apiKey}`,
        },
        body: new URLSearchParams({ service_id: String(serviceId) }),
      },
      { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
    )
    const json = await parseJsonOrThrow(res, "VTUGate", "fetchdataplans")
    const plans: any[] = Array.isArray(json?.data?.data_plans) ? json.data.data_plans : []
    fetched += plans.length

    for (const plan of plans) {
      const code = String(plan.code ?? "")
      const planServiceId = plan.service_id ? String(plan.service_id) : String(serviceId)
      const priceNaira = Number(plan.price)
      const costKobo = Math.round(priceNaira * 100)
      if (!code || Number.isNaN(costKobo) || costKobo <= 0) {
        skipped++
        continue
      }
      // VTUGate's fetchdataplans response returns a genuine plan_code
      // for most plans (e.g. "1gb-7day-cg"), but for some rows "code"
      // is actually just the plan's own price re-echoed as a string
      // (e.g. "1499.91", "20000.01") — not a stable identifier at all.
      // Storing that as plan_code creates a distinct (and meaningless)
      // pricing_rules row every time the price changes, floods the
      // buy-data plan picker with duplicate-looking numeric entries,
      // and can never be reliably re-matched across syncs. A plan_code
      // that parses as a plain number (optionally with a decimal) is
      // never legitimate — every real VTUGate code seen in practice is
      // alphanumeric with letters/dashes — so reject it here rather
      // than downstream, before it ever reaches provider_plan_mappings.
      if (isNumericJunkPlanCode(code)) {
        skipped++
        continue
      }
      const providerPlanId = `${planServiceId}:${code}`
      // VTUGate's own "code" (e.g. "1gb-7day-cg") is already slug-like,
      // but is still just THEIR wording — run it through the same
      // canonicalizer as every other provider so "1gb-7day-cg" from
      // VTUGate and "1GB/7Days/CG" from another provider land on the
      // same plan_code, instead of VTUGate's raw code becoming its own
      // permanent one-provider-only plan entry. Prefer plan.name when
      // present (fuller text to parse from); fall back to code itself.
      const planCode = canonicalizedPlanCode(plan.name || code, network, "data")
      const existing = await findMappingByNaturalKey("data", network, planCode, "vtugate", nativeDB)
      await upsertPlanMapping(
        {
          id: existing?.id,
          serviceType: "data",
          networkOrBiller: network,
          planCode,
          providerKey: "vtugate",
          providerPlanId,
          providerCostKobo: costKobo,
          providerPlanLabel: plan.name ?? null,
        },
        adminUserId,
        nativeDB,
      )
      if (existing) updated++
      else created++
      keptKeys.add(`${network}\u0000${planCode}`)
    }
  }

  // Same permanent-delete-of-stale-rows behavior as syncNombaDataPlans:
  // a network (or individual plan) missing from this full-catalog fetch
  // is deleted, so it stops showing in the admin UI / cost router.
  const deleted = await prunePlanMappings("data", "vtugate", keptKeys, nativeDB)

  return { fetched, created, updated, skipped, deleted }
}

// VTUGate exam pin price sync — uses fetchallservices to discover
// every education row (service_id, product_code, edu_type), then
// geteducationtypeprice per row for the authoritative per-pin price
// (already includes this account's configured markup, per VTUGate's
// docs). No smartcard/customer input needed — this is a genuine
// list-everything sync, unlike cable below.
//
// networkOrBiller must be the real exam board ("WAEC"/"NECO"/"JAMB"/
// "NABTEB") — that's what the customer-facing Buy Exam PIN page sends
// as examBody and what getLivePlanProviderOptions matches on — and
// planCode must be OUR logical pin type ("registration" /
// "result_checker") — see classifyExamPinType. Previously this stored
// VTUGate's raw product_code in BOTH fields, which meant a synced row
// could never match what the buy page actually requests, regardless
// of how many times reconcile ran.
//
// providerPlanId still carries VTUGate's numeric service_id, which is
// what vtuRouter.ts's EXAM_PIN_NETWORK_OVERRIDE_PROVIDERS swaps back
// into req.networkOrBiller right before calling the adapter (VTUGate's
// exam_pin purchase path has no separate plan-id field — it reads the
// product/service identifier off networkOrBiller instead of planCode).
// That override is unaffected by fixing planCode/networkOrBiller here.
export async function syncVtugateExamPinPrices(
  adminUserId: string,
  credentials: { apiKey?: string; baseUrl?: string } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const baseUrl = credentials.baseUrl || process.env.VTUGATE_BASE_URL || "https://api.vtugate.com/api/v1"
  const apiKey = credentials.apiKey || process.env.VTUGATE_API_KEY
  if (!apiKey) throw new Error("VTUGate API key not configured")

  const allServicesRes = await fetchWithRetry(
    `${baseUrl}/fetchallservices`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Bearer ${apiKey}`,
      },
      body: new URLSearchParams(),
    },
    { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
  )
  const allServicesJson = await parseJsonOrThrow(allServicesRes, "VTUGate", "fetchallservices")
  const eduRows: any[] = Array.isArray(allServicesJson?.data)
    ? allServicesJson.data.filter((row: any) => row?.service_type === "education" && row?.product_code && row?.service_id)
    : []

  let fetched = 0
  let created = 0
  let updated = 0
  let skipped = 0
  // One fetchallservices response lists every education row VTUGate
  // offers — a full catalog, so exam_pin mappings not seen here are
  // stale and get pruned at the end.
  const keptKeys = new Set<string>()

  for (const row of eduRows) {
    fetched++
    const productCode = String(row.product_code)
    const serviceId = row.service_id

    const priceRes = await fetchWithRetry(
      `${baseUrl}/geteducationtypeprice`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Bearer ${apiKey}`,
        },
        body: new URLSearchParams({ service_id: String(serviceId) }),
      },
      { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
    )
    const priceJson = await parseJsonOrThrow(priceRes, "VTUGate", "geteducationtypeprice")
    const priceNaira = Number(priceJson?.data?.price)
    const costKobo = Math.round(priceNaira * 100)
    if (!productCode || Number.isNaN(costKobo) || costKobo <= 0) {
      skipped++
      continue
    }

    // Derive the real exam board and pin type from whatever text this
    // row gives us — product_code itself (e.g. "waec-de",
    // "neco-result-checker") plus service_name/edu_type as fallbacks.
    // Both must resolve or this row can never be looked up by the buy
    // page, so an unrecognized row is skipped rather than stored under
    // a networkOrBiller/planCode combination nothing will ever request.
    const classificationText = `${productCode} ${row.service_name ?? ""} ${row.edu_type ?? ""}`
    const examBoard = EXAM_BOARDS.find((board) => classificationText.toUpperCase().includes(board))
    const examPinType = classifyExamPinType(classificationText)
    if (!examBoard || !examPinType) {
      skipped++
      continue
    }

    const providerPlanId = String(serviceId)
    const existing = await findMappingByNaturalKey("exam_pin", examBoard, examPinType, "vtugate", nativeDB)
    await upsertPlanMapping(
      {
        id: existing?.id,
        serviceType: "exam_pin",
        networkOrBiller: examBoard,
        planCode: examPinType,
        providerKey: "vtugate",
        providerPlanId,
        providerCostKobo: costKobo,
        providerPlanLabel: row.service_name ?? row.edu_type ?? null,
      },
      adminUserId,
      nativeDB,
    )
    if (existing) updated++
    else created++
    keptKeys.add(`${examBoard}\u0000${examPinType}`)
  }

  // Same permanent-delete-of-stale-rows behavior as the other
  // full-catalog syncs, scoped to ("exam_pin", "vtugate").
  const deleted = await prunePlanMappings("exam_pin", "vtugate", keptKeys, nativeDB)

  return { fetched, created, updated, skipped, deleted }
}

// VTUGate cable plan sync — admin-triggered, per-smartcard. Unlike data
// and exam_pin, VTUGate has no list-all-cable-plans endpoint; the only
// way to see a biller's plan catalog is to Verify a real smartcard
// number against it (per /verifycabletv docs). This is deliberately
// NOT auto-run against a fake/placeholder smartcard — that would be a
// live verify call against nothing real, and could misbehave or get
// flagged by VTUGate. Instead the admin supplies one real smartcard
// they own/trust per biller, and this captures that biller's full
// plan list + prices (already including markup) in one call.
export async function syncVtugateCablePlans(
  adminUserId: string,
  params: { serviceId: number | string; smartcardNumber: string; biller: string; phone: string },
  credentials: { apiKey?: string; baseUrl?: string } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const baseUrl = credentials.baseUrl || process.env.VTUGATE_BASE_URL || "https://api.vtugate.com/api/v1"
  const apiKey = credentials.apiKey || process.env.VTUGATE_API_KEY
  if (!apiKey) throw new Error("VTUGate API key not configured")

  const res = await fetchWithRetry(
    `${baseUrl}/verifycabletv`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Bearer ${apiKey}`,
      },
      body: new URLSearchParams({
        service_id: String(params.serviceId),
        phone: params.phone,
        smartcard_number: params.smartcardNumber,
      }),
    },
    { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
  )
  const json = await parseJsonOrThrow(res, "VTUGate", "verifycabletv")
  if (!json?.status || !json?.data?.provider_status) {
    throw new Error(json?.message ?? "VTUGate smartcard verification failed")
  }
  const plans: any[] = Array.isArray(json?.data?.cable_plans) ? json.data.cable_plans : []

  let fetched = 0
  let created = 0
  let updated = 0
  let skipped = 0
  // PARTIAL-scope sync: one verifycabletv call returns ONE biller's plan
  // list (whatever smartcard was verified). Pruning must therefore be
  // scoped to exactly this biller — prunePlanMappingsForBiller below —
  // never across ("cable", "vtugate"), or every other biller's valid
  // mappings would be wrongly deleted by each per-biller sync run.
  const keptCodes = new Set<string>()

  for (const plan of plans) {
    fetched++
    const code = String(plan.code ?? "")
    const priceNaira = Number(plan.price)
    const costKobo = Math.round(priceNaira * 100)
    if (!code || Number.isNaN(costKobo) || costKobo <= 0 || isNumericJunkPlanCode(code)) {
      skipped++
      continue
    }
    const planServiceId = plan.service_id ? String(plan.service_id) : String(params.serviceId)
    const providerPlanId = `${planServiceId}:${code}`
    const planCode = canonicalizedPlanCode(plan.name || code, params.biller, "cable")
    const existing = await findMappingByNaturalKey("cable", params.biller, planCode, "vtugate", nativeDB)
    await upsertPlanMapping(
      {
        id: existing?.id,
        serviceType: "cable",
        networkOrBiller: params.biller,
        planCode,
        providerKey: "vtugate",
        providerPlanId,
        providerCostKobo: costKobo,
        providerPlanLabel: plan.name ?? null,
      },
      adminUserId,
      nativeDB,
    )
    if (existing) updated++
    else created++
    keptCodes.add(planCode)
  }

  // Delete only THIS biller's stale rows: a plan VTUGate no longer lists
  // for this biller disappears; every other biller's rows (written by
  // their own per-biller runs) stay untouched.
  const deleted = await prunePlanMappingsForBiller("cable", "vtugate", params.biller, keptCodes, nativeDB)

  return { fetched, created, updated, skipped, deleted }
}

// --- PairGate -------------------------------------------------------
//
// Verified against live docs: https://pairgate.com/developers/data-plans
// and https://pairgate.com/developers/cable-plans (both require the
// Bearer API key already stored on the Providers page).
//
// Data plans: PairGate requires BOTH provider_id (network slug) and
// plan_type (a category label — CG, CG_LITE, SME, GIFTING, AWOOF) as
// query params on GET /data-plans, and doesn't expose a single
// "everything" endpoint — so this is a two-step sync, same shape as
// VTUGate's: first call GET /data-plans/categories to discover every
// (provider, plan_type) combination that actually exists, then fetch
// each one in turn. Response is { data: { "<ProviderName>": [
// { plan_id, name, price, duration } ] } } — grouped by provider
// display name (e.g. "MTN"), not slug, so NETWORK_LABEL normalizes
// that against the same "MTN"/"Glo"/"Airtel"/"9mobile" convention
// every other provider's mappings use.
//
// Cable plans: simpler — one GET /cable-plans?provider_id=<slug> per
// billers, response shaped the same way: { data: { "DSTV": [
// { plan_id, name, price } ] } }.
//
// Both endpoints return `price` already in naira (not kobo), same
// unit ClubKonnect/VTUGate use, so the *100 conversion below matches.

const PAIRGATE_CABLE_PROVIDER_SLUGS: Record<string, string> = {
  DSTV: "dstv",
  GOtv: "gotv",
  StarTimes: "startimes",
}

// Both Pairgate sync loops below fire one HTTP call per category/slug
// in a tight loop with zero pacing between iterations. fetchWithRetry
// already backs off *within* a single call on a 429, but that doesn't
// help here — Pairgate's limit is per-second across ALL calls, so a
// data sync with a dozen-plus categories can trip it repeatedly before
// any individual call's own retry logic matters, as seen live ("Please
// wait 1 seconds before retrying" firing on both Data and Cable syncs
// back to back). A small fixed delay between iterations keeps every
// request loop comfortably under a 1-request-per-second ceiling
// without needing to know Pairgate's exact limit.
// Module-scope gate (not just a fixed delay): serializes every Pairgate
// call this process makes, including the very first one of a sync run,
// and backs off harder the longer 429s persist. A fixed delay before
// each call doesn't help when two syncs overlap (e.g. Data sync fired
// while Cable sync's own gaps are still running) — both independently
// wait their own 1500-3000ms and can still both land in the same
// window. This instead makes every call wait for the PREVIOUS Pairgate
// call's own gap to have elapsed, process-wide, before firing.
let pairgateNextSlotAt = 0
let pairgateConsecutive429s = 0
const PAIRGATE_BASE_GAP_MS = 4000

async function pairgateThrottleDelay() {
  const now = Date.now()
  const wait = Math.max(0, pairgateNextSlotAt - now)
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
  // Back off the gap itself on repeated 429s — a full-catalog Data sync
  // issuing live 429s even with pacing in place means the real window
  // is wider than our base guess, not just that this one call was
  // unlucky. Reset happens in pairgateNoteSuccess below.
  const gap = PAIRGATE_BASE_GAP_MS * 2 ** Math.min(pairgateConsecutive429s, 3)
  pairgateNextSlotAt = Date.now() + gap
}

function pairgateNoteResult(res: Response) {
  if (res.status === 429) {
    pairgateConsecutive429s++
  } else if (res.ok) {
    pairgateConsecutive429s = 0
  }
}

// Cable billers as PairGate might return their provider_name (casing
// varies by doc example — "DSTV" in the docs, but treat this as
// case-insensitive-ish by normalizing both sides at lookup time)
// against our own NETWORKS_OR_BILLERS convention ("DSTV", "GOtv",
// "StarTimes"). Separate from NETWORK_LABEL, which is mobile-network
// only (MTN/Glo/Airtel/9mobile) and would silently pass cable billers
// through unmapped/mis-cased if reused here.
const PAIRGATE_CABLE_BILLER_LABEL: Record<string, string> = {
  dstv: "DSTV",
  gotv: "GOtv",
  startimes: "StarTimes",
}

interface PairgatePlanEntry {
  plan_id?: string | number
  name?: string
  price?: number | string
  duration?: number | string
}

function parsePairgatePlansByProvider(json: any): Record<string, PairgatePlanEntry[]> {
  const data = json?.data
  if (!data || typeof data !== "object") return {}
  const out: Record<string, PairgatePlanEntry[]> = {}
  for (const [providerName, entries] of Object.entries(data)) {
    out[providerName] = Array.isArray(entries) ? (entries as PairgatePlanEntry[]) : []
  }
  return out
}

async function pairgateUpsertPlans(
  serviceType: "data" | "cable",
  providerName: string,
  entries: PairgatePlanEntry[],
  adminUserId: string,
  nativeDB: any,
  counts: { created: number; updated: number; skipped: number },
  keptKeys: Set<string>,
) {
  // Cable: reject an unrecognized provider name outright instead of
  // passing it through as-is. Pairgate's /cable-plans response is
  // fetched per-slug (dstv/gotv/startimes), but its JSON can group
  // entries under whatever provider key IT uses for that response —
  // seen live returning a "Showmax" group nested inside the startimes
  // fetch (StarTimes decoders commonly bundle Showmax in Nigeria, so
  // Pairgate's own catalog apparently reflects that). The old
  // `?? providerName` fallback silently stored that raw, unmapped
  // string as network_or_biller — which filed StarTimes's own
  // basic/nova/etc. plans under a literal "Showmax" row. Once a
  // correctly-labeled StarTimes sync later tried to write the same
  // plan_code under "StarTimes", it collided with the mislabeled
  // "Showmax" duplicate on the UNIQUE(service_type, network_or_biller,
  // plan_code, provider_key) constraint — exactly the crash seen live.
  // Skipping (not guessing) an unmapped cable provider name keeps a
  // future new Pairgate grouping from repeating this corruption; add
  // it to PAIRGATE_CABLE_BILLER_LABEL once confirmed which real biller
  // it should map to.
  if (serviceType === "cable") {
    const mapped = PAIRGATE_CABLE_BILLER_LABEL[providerName.toLowerCase()]
    if (!mapped) {
      counts.skipped += entries.length
      return
    }
  }
  const network =
    serviceType === "cable" ? PAIRGATE_CABLE_BILLER_LABEL[providerName.toLowerCase()] : canonicalNetworkLabel(providerName)
  for (const entry of entries) {
    const planId = String(entry.plan_id ?? "")
    const priceRaw = entry.price
    const priceNaira = typeof priceRaw === "string" ? parseFloat(priceRaw.replace(/[^0-9.]/g, "")) : Number(priceRaw)
    const costKobo = Math.round(priceNaira * 100)
    if (!planId || Number.isNaN(costKobo) || costKobo <= 0) {
      counts.skipped++
      continue
    }
    // Prefer a slug derived from entry.name (Pairgate's real plan
    // label, previously only stored cosmetically as
    // providerPlanLabel) so plan_code is a stable human-readable
    // identifier instead of the raw numeric plan_id or price. Only
    // fall back to the prefixed numeric ID if Pairgate sent no name.
    //
    // Pairgate's /data-plans response carries validity as a SEPARATE
    // `duration` field (see docs excerpt above the interface) — it is
    // NOT embedded in `entry.name` for many plans (e.g. "110MB",
    // "150MB (AWOOF)", "1GB Social Plan Platforms" all omit it). The
    // canonical-key parser only reads the text it's given, so passing
    // entry.name alone silently drops validity for every such plan —
    // these then fail confident parsing downstream (no validity found)
    // and can never merge with the same real plan synced from another
    // provider that does spell out the day count. Appending "<N>days"
    // when Pairgate supplies a duration (and only then — never invent
    // one) lets the existing parser pick it up exactly as if the
    // provider had written it inline, with no change needed to
    // planNormalization.ts itself.
    const durationNum =
      typeof entry.duration === "string" ? parseFloat(entry.duration) : entry.duration
    const nameWithDuration =
      entry.name && typeof durationNum === "number" && !Number.isNaN(durationNum) && durationNum > 0
        ? `${entry.name} ${durationNum}days`
        : entry.name
    const planCode = nameWithDuration ? canonicalizedPlanCode(nameWithDuration, network, serviceType) : `pg-${planId}`
    if (isNumericJunkPlanCode(planCode)) {
      counts.skipped++
      continue
    }
    const existing = await findMappingByNaturalKey(serviceType, network, planCode, "pairgate", nativeDB)
    await upsertPlanMapping(
      {
        id: existing?.id,
        serviceType,
        networkOrBiller: network,
        planCode,
        providerKey: "pairgate",
        providerPlanId: planId,
        providerCostKobo: costKobo,
        // Store the duration-augmented label, not just entry.name, so
        // provider_plan_label stays a faithful record of what actually
        // produced planCode — useful for debugging/re-running the
        // migration later without needing to re-fetch from Pairgate.
        providerPlanLabel: nameWithDuration ?? null,
      },
      adminUserId,
      nativeDB,
    )
    if (existing) counts.updated++
    else counts.created++
    keptKeys.add(`${network}\u0000${planCode}`)
  }
}

export async function syncPairgateDataPlans(
  adminUserId: string,
  credentials: { apiKey?: string; baseUrl?: string } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const baseUrl = credentials.baseUrl || process.env.PAIRGATE_BASE_URL || "https://pairgate.com/api/v1"
  const apiKey = credentials.apiKey || process.env.PAIRGATE_API_KEY
  if (!apiKey) throw new Error("Pairgate API key not configured")

  const headers = { Authorization: `Bearer ${apiKey}`, "Cache-Control": "no-cache" }

  // Pace this sync's very first request too. Pairgate's limit is
  // per-second across ALL calls on the account, not per-sync-run — if
  // this Data sync fires right after a prior Pairgate call (e.g. the
  // Cable sync run moments earlier from the same admin screen), the
  // /data-plans/categories call below can land inside that same
  // 1-second window and get rejected with a 429 (seen live as a raw
  // "Too Many Requests" HTML page, not JSON, since Pairgate's rate
  // limiter responds before reaching its own API/JSON layer).
  // fetchWithRetry's own backoff doesn't fully cover this: Retry-After
  // is per-attempt, and without an upfront gap several retries can
  // still each land in an already-occupied window. Previously the
  // throttle only ran *after* categories succeeded (before the loop),
  // leaving this first call unpaced.
  await pairgateThrottleDelay()

  // Discover every (provider_id, plan_type) pair that actually exists,
  // rather than hardcoding the plan_type list — categories vary per
  // network and PairGate may add new ones without notice.
  const categoriesRes = await fetchWithRetry(
    `${baseUrl}/data-plans/categories`,
    { method: "GET", headers },
    // retries bumped to 4 for Pairgate specifically: fetchWithRetry
    // now honors their Retry-After header when present, but that only
    // helps if there's attempt budget left to use it — 2 retries left
    // almost no room after a 429, which is exactly what kept failing
    // live even with inter-request pacing in place.
    { retries: 4, timeoutMs: 15_000, retryUnsafe: false },
  )
  pairgateNoteResult(categoriesRes)
  const categoriesJson = await parseJsonOrThrow(categoriesRes, "Pairgate", "data-plans/categories")
  const categories: { provider_name?: string; plan_type?: string }[] = Array.isArray(categoriesJson?.data)
    ? categoriesJson.data
    : []

  let fetched = 0
  const counts = { created: 0, updated: 0, skipped: 0, deleted: 0 }
  // Every (provider, plan_type) category is fetched in one run — a full
  // catalog — so stale ("data", "pairgate") rows can be pruned at the
  // end. Kept keys are collected inside pairgateUpsertPlans.
  const keptKeys = new Set<string>()

  // Pace even the first plans call after the categories call — both
  // count against the same per-second limit, and firing the loop's
  // first request immediately after categories returns is exactly how
  // a 429 can happen before any inter-iteration delay gets a chance to
  // matter.
  await pairgateThrottleDelay()

  for (let i = 0; i < categories.length; i++) {
    const cat = categories[i]
    const providerName = cat.provider_name
    const planType = cat.plan_type
    if (!providerName || !planType) continue
    const providerSlug = providerName.toLowerCase()

    const plansRes = await fetchWithRetry(
      `${baseUrl}/data-plans?provider_id=${encodeURIComponent(providerSlug)}&plan_type=${encodeURIComponent(planType)}`,
      { method: "GET", headers },
      { retries: 4, timeoutMs: 15_000, retryUnsafe: false },
    )
    pairgateNoteResult(plansRes)
    const plansJson = await parseJsonOrThrow(plansRes, "Pairgate", "data-plans")
    const byProvider = parsePairgatePlansByProvider(plansJson)

    for (const [returnedProviderName, entries] of Object.entries(byProvider)) {
      fetched += entries.length
      await pairgateUpsertPlans("data", returnedProviderName, entries, adminUserId, nativeDB, counts, keptKeys)
    }

    if (i < categories.length - 1) await pairgateThrottleDelay()
  }

  // Plans absent from this full-catalog run are deleted — the same
  // permanent-delete convention as the other full-catalog syncs.
  counts.deleted = await prunePlanMappings("data", "pairgate", keptKeys, nativeDB)

  return { fetched, ...counts }
}

export async function syncPairgateCablePlans(
  adminUserId: string,
  credentials: { apiKey?: string; baseUrl?: string } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const baseUrl = credentials.baseUrl || process.env.PAIRGATE_BASE_URL || "https://pairgate.com/api/v1"
  const apiKey = credentials.apiKey || process.env.PAIRGATE_API_KEY
  if (!apiKey) throw new Error("Pairgate API key not configured")

  const headers = { Authorization: `Bearer ${apiKey}`, "Cache-Control": "no-cache" }

  let fetched = 0
  const counts = { created: 0, updated: 0, skipped: 0, deleted: 0 }
  // One run fetches every configured biller slug (DSTV/GOtv/StarTimes)
  // — full coverage of the configured catalog — so stale ("cable",
  // "pairgate") rows can be pruned at the end. Entries Pairgate nests
  // under an unmapped provider name (e.g. a "Showmax" group inside the
  // StarTimes fetch) are skipped by pairgateUpsertPlans and therefore
  // NOT in keptKeys, so any such mislabeled rows left over from before
  // that fix are cleaned up by the prune too.
  const keptKeys = new Set<string>()

  const slugEntries = Object.entries(PAIRGATE_CABLE_PROVIDER_SLUGS)
  for (let i = 0; i < slugEntries.length; i++) {
    const [, slug] = slugEntries[i]
    const res = await fetchWithRetry(
      `${baseUrl}/cable-plans?provider_id=${encodeURIComponent(slug)}`,
      { method: "GET", headers },
      { retries: 4, timeoutMs: 15_000, retryUnsafe: false },
    )
    pairgateNoteResult(res)
    const json = await parseJsonOrThrow(res, "Pairgate", "cable-plans")
    const byProvider = parsePairgatePlansByProvider(json)

    for (const [returnedProviderName, entries] of Object.entries(byProvider)) {
      fetched += entries.length
      await pairgateUpsertPlans("cable", returnedProviderName, entries, adminUserId, nativeDB, counts, keptKeys)
    }

    if (i < slugEntries.length - 1) await pairgateThrottleDelay()
  }

  // Same permanent-delete convention as syncPairgateDataPlans, scoped to
  // the "cable" service type.
  counts.deleted = await prunePlanMappings("cable", "pairgate", keptKeys, nativeDB)

  return { fetched, ...counts }
}

// Inlomax — single GET /api/services call returns its entire live
// catalog (data plans, cable plans, exam pins, airtime discounts,
// electricity discos) in one response, unlike every other provider
// above which needs one call per network/biller. See
// src/services/providers/vtu/inlomax.ts for the purchase-side
// adapter and https://inlomax.com/docs/services for the confirmed
// response shape:
//   { status, message, data: { airtime, dataPlans, cablePlans, electricity, education } }
//
// dataPlans, cablePlans, and education are synced here as genuine
// per-item catalogs with their own serviceID + price. electricity
// is a flat percentage discount off face value (see adapter
// comment), same non-catalog shape as ClubKonnect/VTUGate's
// electricity, so it stays configured manually via pricing_rules
// rather than synced here.
//
// airtime is different: it IS a flat percentage discount off face
// value like electricity (no per-amount catalog), but unlike
// electricity, Inlomax's airtime purchase endpoint still requires a
// per-network serviceID (confirmed live: sending the plain network
// slug like "mtn" as serviceID fails with "Service ID is
// incorrect" — Inlomax's airtime serviceIDs are provider-specific
// codes, not the network name itself). So there's nothing to price
// here, but the airtime block's { network, serviceID } pairs from
// this same /services response ARE synced below — not into
// provider_plan_mappings (airtime has no plan code to key on), but
// into the inlomax provider's own credentials_json, under
// airtimeServiceIds, as { "mtn": "<serviceID>", ... }. The adapter
// (inlomax.ts) reads that map at purchase time instead of sending
// req.networkOrBiller straight through.
function parseInlomaxCurrency(raw: unknown): number {
  // Inlomax's amounts are sometimes comma-formatted strings (e.g.
  // "4,000.00" on cablePlans) and sometimes plain numbers/numeric
  // strings (dataPlans' "amount"). Strip everything but digits and
  // the decimal point before parsing either way.
  if (typeof raw === "number") return raw
  return parseFloat(String(raw ?? "").replace(/[^0-9.]/g, ""))
}

export async function syncInlomaxPlans(
  adminUserId: string,
  credentials: { apiKey?: string; baseUrl?: string; testMode?: string } = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const testMode = credentials.testMode === "true" || credentials.testMode === "1"
  const baseUrl =
    credentials.baseUrl ||
    process.env.INLOMAX_BASE_URL ||
    (testMode ? "https://inlomax.com/sandbox" : "https://inlomax.com/api")
  const apiKey = credentials.apiKey || process.env.INLOMAX_API_KEY
  if (!apiKey) throw new Error("Inlomax API key not configured")

  const res = await fetchWithRetry(
    `${baseUrl}/services`,
    {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Token ${apiKey}`,
      },
    },
    { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
  )
  const json = await parseJsonOrThrow(res, "Inlomax", "services")
  const data = json?.data ?? {}

  let fetched = 0
  let created = 0
  let updated = 0
  let skipped = 0

  const rows: PlanMappingInput[] = []

  // Data plans — { serviceID, network, dataPlan, amount, dataType, validity }
  const dataPlans: any[] = Array.isArray(data.dataPlans) ? data.dataPlans : []
  fetched += dataPlans.length
  for (const plan of dataPlans) {
    const serviceId = String(plan.serviceID ?? "")
    // Inlomax's network casing varies ("MTN"/"Glo"/"GLO"/"9mobile"/...)
    // — canonicalize so mappings always land on "MTN"/"Glo"/"Airtel"/
    // "9mobile" instead of the raw provider spelling.
    const network = canonicalNetworkLabel(String(plan.network ?? ""))
    const costKobo = Math.round(parseInlomaxCurrency(plan.amount) * 100)
    if (!serviceId || !network || Number.isNaN(costKobo) || costKobo <= 0) {
      skipped++
      continue
    }
    // dataType (e.g. "CORPORATE GIFTING", "SME", "AWOOF") disambiguates
    // otherwise-identical-looking plans on the same network.
    const label = [plan.dataPlan, plan.validity, plan.dataType].filter(Boolean).join(" ")
    rows.push({
      serviceType: "data",
      networkOrBiller: network,
      planCode: canonicalizedPlanCode(label || String(plan.dataPlan ?? ""), network, "data"),
      providerKey: "inlomax",
      providerPlanId: serviceId,
      providerCostKobo: costKobo,
      providerPlanLabel: label || null,
    })
  }

  // Cable plans — { serviceID, cablePlan, cable, amount, discount }
  const cablePlans: any[] = Array.isArray(data.cablePlans) ? data.cablePlans : []
  fetched += cablePlans.length
  for (const plan of cablePlans) {
    const serviceId = String(plan.serviceID ?? "")
    const biller = canonicalNetworkLabel(String(plan.cable ?? ""))
    const costKobo = Math.round(parseInlomaxCurrency(plan.amount) * 100)
    if (!serviceId || !biller || Number.isNaN(costKobo) || costKobo <= 0) {
      skipped++
      continue
    }
    rows.push({
      serviceType: "cable",
      networkOrBiller: biller,
      planCode: canonicalizedPlanCode(String(plan.cablePlan ?? ""), biller, "cable"),
      providerKey: "inlomax",
      providerPlanId: serviceId,
      providerCostKobo: costKobo,
      providerPlanLabel: plan.cablePlan ?? null,
    })
  }

  // Exam pins — { serviceID, type, amount }. Skip (rather than guess)
  // when classifyExamPinType can't tell the pin kind.
  const education: any[] = Array.isArray(data.education) ? data.education : []
  fetched += education.length
  for (const plan of education) {
    const serviceId = String(plan.serviceID ?? "")
    const board = String(plan.type ?? "").toUpperCase()
    const costKobo = Math.round(parseInlomaxCurrency(plan.amount) * 100)
    // Inlomax sends only the board name ("WAEC", "NECO", "NABTEB"), which the
    // classifier cannot read, so every exam pin was skipped. Their listed prices
    // are at result-checker level, far below exam registration.
    const pinType =
      classifyExamPinType(`${plan.type ?? ""} ${plan.label ?? ""}`) ??
      (["WAEC", "NECO", "NABTEB"].includes(board) ? "result_checker" : null)
    if (!serviceId || !board || !pinType || Number.isNaN(costKobo) || costKobo <= 0) {
      skipped++
      continue
    }
    rows.push({
      serviceType: "exam_pin",
      networkOrBiller: board,
      planCode: pinType,
      providerKey: "inlomax",
      providerPlanId: serviceId,
      providerCostKobo: costKobo,
      providerPlanLabel: String(plan.type ?? "") || null,
    })
  }

  // One SELECT per service type + a few native batch() calls total,
  // instead of 2 D1 calls per plan (the cause of the subrequest-limit error).
  // Kept keys per service type for the pruning below — data, cable and
  // exam_pin all arrive in ONE response here, so each type's set must be
  // pruned separately (pruning "data" with cable's keys would delete
  // every data row).
  const keptByType: Record<string, Set<string>> = {
    data: new Set(),
    cable: new Set(),
    exam_pin: new Set(),
  }
  for (const row of rows) {
    keptByType[row.serviceType]?.add(`${row.networkOrBiller}\u0000${row.planCode}`)
  }
  const written = await batchUpsertPlanMappings(rows, adminUserId, nativeDB)
  created += written.created
  updated += written.updated

  // Plans absent from this catalog response are deleted, per service
  // type — same permanent-delete convention as the other full-catalog
  // syncs. Empty sets (a type missing from the response entirely) are
  // skipped by the empty-set guard inside prunePlanMappings.
  let deleted = 0
  deleted += await prunePlanMappings("data", "inlomax", keptByType.data, nativeDB)
  deleted += await prunePlanMappings("cable", "inlomax", keptByType.cable, nativeDB)
  deleted += await prunePlanMappings("exam_pin", "inlomax", keptByType.exam_pin, nativeDB)

  // Airtime — { network, serviceID } per Inlomax's /services response
  // (field name confirmed live as "network"; serviceID field name has
  // been seen as both "serviceID" and "serviceId" across Inlomax's
  // docs revisions, so both are accepted defensively). No price here
  // (airtime is a flat discount, not a catalog) — only the
  // network -> serviceID mapping the purchase adapter actually needs.
  // Keyed lowercase to match req.networkOrBiller as sent by the
  // frontend ("mtn", "glo", "airtel", "9mobile"), NOT NETWORK_LABEL's
  // display-case keys (those are for data/cable/exam_pin mappings,
  // which key by the canonical display label instead).
  const airtime: any[] = Array.isArray(data.airtime) ? data.airtime : []
  fetched += airtime.length
  const airtimeServiceIds: Record<string, string> = {}
  for (const entry of airtime) {
    const network = String(entry.network ?? entry.Network ?? "").toLowerCase().trim()
    const serviceId = String(entry.serviceID ?? entry.serviceId ?? "").trim()
    if (!network || !serviceId) {
      skipped++
      continue
    }
    airtimeServiceIds[network] = serviceId
  }

  const airtimeServiceIdsSynced = Object.keys(airtimeServiceIds).length
  if (airtimeServiceIdsSynced > 0) {
    // Stored on the inlomax provider's own credentials_json (merged,
    // not overwritten — updateVtuProviderConfig merges credential
    // keys) so inlomax.ts's purchase() can read it straight off the
    // credentials object it's already passed, same as apiKey/baseUrl.
    await updateVtuProviderConfig(
      "inlomax",
      { credentials: { airtimeServiceIds: JSON.stringify(airtimeServiceIds) } },
      adminUserId,
      nativeDB,
    )
  }

  return { fetched, created, updated, skipped, deleted, airtimeServiceIdsSynced }
}

// ============================================================================
// Nomba (December 2026)
// ============================================================================
// Nomba's data bundles and cable TV packages are genuine per-item
// catalogs, so they sync into provider_plan_mappings the same way as
// every other plan-coded provider — that mapping table is what lets the
// cost-based router consider Nomba when picking the cheapest provider
// per plan (see the provider_plan_mappings comment in schema.sql).
// Verified endpoint shapes (developer.nomba.com, December 2026):
//   GET /v1/bill/data-plan/{telco}    -> data: [{ plan, amount (NAIRA), productId }]
//     telco is lowercase mtn | glo | airtel | 9mobile. The docs warn the
//     catalog changes at any time — sync live, never hardcode.
//   GET /v2/bill/cableTvProduct?cableTvType={dstv|gotv|startimes|showmax}
//                                     -> data: [{ productId, subScriptionType, amount (NAIRA) }]
//     productId is what the /v2/bill/cabletv purchase call wants.
// Electricity is NOT synced: Nomba's electricity endpoint has no plan
// catalog (just disco lookup + pay-per-amount), same non-catalog shape
// as every other provider's electricity — it stays configured via
// pricing_rules. Betting likewise has no plan catalog.
// Auth is the shared Nomba OAuth2 client-credentials helper
// (src/services/providers/nomba-auth.ts) reading the VTU provider's
// credentials_json (accountId/clientId/clientSecret) exactly like the
// vtu/nomba.ts adapter does.

const NOMBA_TELCO_NETWORK_LABEL: Record<string, string> = {
  mtn: "MTN",
  glo: "Glo",
  airtel: "Airtel",
  "9mobile": "9mobile",
}

// Same convention as the VTU adapter's resolveCableTvType — Nomba's own
// cableTvType values, mapped to the biller labels the rest of the
// platform stores in network_or_biller. GOTV must be "GOtv" (the exact
// biller string the Buy Cable page and every other sync use) — writing
// "GOTV" filed Nomba's GOtv plans under a label the buy page never
// queries, the same mislabeling class as the mobile-network casing bug.
const NOMBA_CABLE_TYPE_LABEL: Record<string, string> = {
  dstv: "DSTV",
  gotv: "GOtv",
  startimes: "StarTimes",
  showmax: "Showmax",
}

export async function syncNombaDataPlans(
  adminUserId: string,
  credentials: Record<string, string | undefined> = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const auth = await buildNombaAuthHeaders(credentials)

  let fetched = 0
  const counts = { created: 0, updated: 0, skipped: 0, deleted: 0 }
  const keptKeys = new Set<string>()

  for (const telco of Object.keys(NOMBA_TELCO_NETWORK_LABEL)) {
    const res = await fetchWithRetry(
      `${auth.baseUrl}/v1/bill/data-plan/${telco}`,
      { method: "GET", headers: auth.headers },
      { retries: 3, timeoutMs: 15_000, retryUnsafe: false },
    )
    const json = await parseJsonOrThrow(res, "Nomba", `data-plan/${telco}`)
    const plans: any[] = Array.isArray(json?.data) ? json.data : []
    const network = NOMBA_TELCO_NETWORK_LABEL[telco]

    for (const entry of plans) {
      fetched++
      const productId = String(entry?.productId ?? "")
      const priceNaira = Number(entry?.amount)
      const label = typeof entry?.plan === "string" ? entry.plan : ""
      const costKobo = Math.round(priceNaira * 100)
      if (!productId || Number.isNaN(costKobo) || costKobo <= 0 || !label) {
        counts.skipped++
        continue
      }
      // plan label (e.g. "20MB -> 1Day (N50)") -> our canonical plan
      // code, so the same real-world plan synced from another provider
      // can merge on the same pricing_rules row.
      const planCode = canonicalizedPlanCode(label, network, "data")
      if (isNumericJunkPlanCode(planCode)) {
        counts.skipped++
        continue
      }
      const existing = await findMappingByNaturalKey("data", network, planCode, "nomba", nativeDB)
      await upsertPlanMapping(
        {
          id: existing?.id,
          serviceType: "data",
          networkOrBiller: network,
          planCode,
          providerKey: "nomba",
          providerPlanId: productId,
          providerCostKobo: costKobo,
          providerPlanLabel: label,
        },
        adminUserId,
        nativeDB,
      )
      if (existing) counts.updated++
      else counts.created++
      keptKeys.add(`${network}\u0000${planCode}`)
    }
  }

  // Any existing nomba "data" mapping not returned by this sync is a plan
  // Nomba no longer offers - permanently delete it so it stops showing
  // anywhere in the admin UI / cost router.
  counts.deleted = await prunePlanMappings("data", "nomba", keptKeys, nativeDB)

  return { fetched, ...counts }
}

export async function syncNombaCablePlans(
  adminUserId: string,
  credentials: Record<string, string | undefined> = {},
  nativeDB?: any,
): Promise<PlanSyncResult> {
  const auth = await buildNombaAuthHeaders(credentials)

  let fetched = 0
  const counts = { created: 0, updated: 0, skipped: 0, deleted: 0 }
  const keptKeys = new Set<string>()

  for (const [cableTvType, network] of Object.entries(NOMBA_CABLE_TYPE_LABEL)) {
    const res = await fetchWithRetry(
      `${auth.baseUrl}/v2/bill/cableTvProduct?cableTvType=${encodeURIComponent(cableTvType)}`,
      { method: "GET", headers: auth.headers },
      { retries: 3, timeoutMs: 15_000, retryUnsafe: false },
    )
    const json = await parseJsonOrThrow(res, "Nomba", `cableTvProduct?cableTvType=${cableTvType}`)
    const plans: any[] = Array.isArray(json?.data) ? json.data : []

    for (const entry of plans) {
      fetched++
      const productId = String(entry?.productId ?? "")
      const priceNaira = Number(entry?.amount)
      // subScriptionType is Nomba's plan label (e.g. "DSTV_STARTER_E36").
      const label = typeof entry?.subScriptionType === "string" ? entry.subScriptionType : ""
      const costKobo = Math.round(priceNaira * 100)
      if (!productId || Number.isNaN(costKobo) || costKobo <= 0 || !label) {
        counts.skipped++
        continue
      }
      const planCode = canonicalizedPlanCode(label, network, "cable")
      if (isNumericJunkPlanCode(planCode)) {
        counts.skipped++
        continue
      }
      const existing = await findMappingByNaturalKey("cable", network, planCode, "nomba", nativeDB)
      await upsertPlanMapping(
        {
          id: existing?.id,
          serviceType: "cable",
          networkOrBiller: network,
          planCode,
          providerKey: "nomba",
          providerPlanId: productId,
          providerCostKobo: costKobo,
          providerPlanLabel: label,
        },
        adminUserId,
        nativeDB,
      )
      if (existing) counts.updated++
      else counts.created++
      keptKeys.add(`${network}\u0000${planCode}`)
    }
  }

  // Same permanent-delete-of-stale-rows behavior as syncNombaDataPlans, for
  // the "cable" service type.
  counts.deleted = await prunePlanMappings("cable", "nomba", keptKeys, nativeDB)

  return { fetched, ...counts }
}

// ============================================================================
// mySubwallet (December 2026)
// ============================================================================
// Verified against https://docs.mysubwallet.ng (live OpenAPI pulled from
// api.mysubwallet.ng/openapi.json). Unlike Inlomax's single /services dump,
// mySubwallet exposes one catalog endpoint per service:
//   GET /api/data-plan        -> { status, plan: [{ network, network_type, name, plan_id, amount }] }
//   GET /api/cable-plans      -> { status, plan: [{ cable_name, plan_name, plan_price, plan_id }] }
//   GET /api/exam-bodies      -> { status, plan: [{ exam_name, plan_id, amount: "₦5,350.00" }] }
//   GET /api/cable-providers  -> { status, provider: [{ id, plan_id, cable_name }] }
//   GET /api/discos           -> { status, bill: [{ plan_id, disco_name, logo }] }
//   GET /api/betting-billers  -> { status, data: [{ id, name, logo, ... }] }
//   GET /api/networks         -> { status, network: [{ network, plan_id }] }
// Every response carries the string `status` envelope; 401 = bad token,
// 402 = insufficient provider wallet balance. Auth is
// `Authorization: Token <apiKey>` where apiKey is the AccessToken from
// POST /api/user (stored as credentials.apiKey).
//
// Besides plan mappings, this sync writes four credential maps onto the
// mysubwallet provider row (merged via updateVtuProviderConfig, never
// overwriting the admin's apiKey/baseUrl/testMode):
//   cableProviderIds   { GOTV: 1, DSTV: 2, STARTIME: 3, ... } (purchase + verification)
//   discoIds           { IKEDC: 1, EKEDC: 2, ... } (purchase + verification)
//   bettingBillerIds   { Bet9ja: 5, MSport: 2, ... } (purchase + verification)
//   airtimeNetworkIds  { mtn: 1, airtel: 2, glo: 3, "9mobile": 4 } (fixed ids,
//                      synced from /api/networks for verification/display)
// Nothing is hardcoded in the adapter - a missing ID fails the purchase with
// a "run the sync" message instead of guessing.

// mySubwallet's exam catalog carries NO pin-type wording - just a board name
// and a price ("WAEC" / ₦5,350.00). Inlomax has the same gap and the same
// convention: assume result_checker, but say so loudly in the admin result so
// the admin verifies against the provider dashboard before enabling the
// service (registration pins cost far more than checkers).
const MYSUBWALLET_EXAM_NOTE = "Their catalog shows one price per exam body with no pin type. We filed each as result_checker - verify each price against your mySubwallet dashboard before selling registration pins."

// mySubwallet spells its cable provider "STARTIME" (no trailing S); our pages
// and every other sync use "StarTimes". Everything else routes through
// canonicalNetworkLabel (dstv/gotv/showmax are already in its map).
function mySubwalletCableLabel(rawName: string): string {
  const key = String(rawName ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")
  if (key === "startime" || key === "startimes") return "StarTimes"
  return canonicalNetworkLabel(String(rawName ?? ""))
}

// disco_name keywords -> our short codes. Order matters: check "port
// harcourt" before "harcourt" could match nothing, etc. Applied to
// lowercase disco_name from /api/discos; anything unmatched is skipped
// rather than guessed (the adapter fails loudly when a needed ID is absent).
const DISCO_KEYWORD_MAP: { keyword: string; code: string }[] = [
  { keyword: "ikeja", code: "IKEDC" },
  { keyword: "eko", code: "EKEDC" },
  { keyword: "abuja", code: "AEDC" },
  { keyword: "port harcourt", code: "PHEDC" },
  { keyword: "portharcourt", code: "PHEDC" },
  { keyword: "phedc", code: "PHEDC" },
  { keyword: "ibadan", code: "IBEDC" },
  { keyword: "kano", code: "KEDCO" },
  { keyword: "kaduna", code: "KAEDCO" },
  { keyword: "jos", code: "JED" },
  { keyword: "enugu", code: "EEDC" },
  { keyword: "benin", code: "BEDC" },
  { keyword: "yola", code: "YEDC" },
]

function mySubwalletDiscoCode(discoName: string): string | null {
  const lower = String(discoName ?? "").toLowerCase()
  for (const { keyword, code } of DISCO_KEYWORD_MAP) {
    if (lower.includes(keyword)) return code
  }
  return null
}

// mySubwallet amounts arrive as display strings ("₦5,350.00", "194",
// "4400.00") or numbers. Strip everything except digits and the dot.
function parseMySubwalletNaira(raw: unknown): number {
  if (typeof raw === "number") return raw
  return parseFloat(String(raw ?? "").replace(/[^0-9.]/g, ""))
}

export interface MySubwalletSyncResult extends PlanSyncResult {
  // Counts of credential-map entries written (not provider_plan_mappings
  // rows, so kept out of fetched/created/updated/skipped, same as Inlomax's
  // airtimeServiceIdsSynced).
  cableProviderIdsSynced?: number
  discoIdsSynced?: number
  bettingBillerIdsSynced?: number
  airtimeNetworkIdsSynced?: number
  examPinTypeNote?: string
}

async function mySubwalletCatalogGet(
  baseUrl: string,
  apiKey: string,
  path: string,
  label: string,
): Promise<any> {
  const res = await fetchWithRetry(
    `${baseUrl}${path}`,
    { method: "GET", headers: { "Content-Type": "application/json", Authorization: `Token ${apiKey}` } },
    { retries: 2, timeoutMs: 20_000, retryUnsafe: false },
  )
  const json = await parseJsonOrThrow(res, "mySubwallet", label)
  if (String(json?.status ?? "").toLowerCase() === "fail") {
    throw new Error(json?.message ?? `mySubwallet ${label} returned a failing status`)
  }
  return json
}

export async function syncMySubwalletPlans(
  adminUserId: string,
  credentials: { apiKey?: string; baseUrl?: string; testMode?: string } = {},
  nativeDB?: any,
): Promise<MySubwalletSyncResult> {
  const testMode = credentials.testMode === "true" || credentials.testMode === "1"
  const baseUrl =
    credentials.baseUrl ||
    process.env.MYSUBWALLET_BASE_URL ||
    (testMode ? "https://sandbox.mysubwallet.ng" : "https://api.mysubwallet.ng")
  const apiKey = credentials.apiKey || process.env.MYSUBWALLET_API_KEY
  if (!apiKey) throw new Error("mySubwallet API key not configured")

  let fetched = 0
  let created = 0
  let updated = 0
  let skipped = 0

  const rows: PlanMappingInput[] = []

  // a) Data plans -> provider_plan_mappings (serviceType "data").
  const dataJson = await mySubwalletCatalogGet(baseUrl, apiKey, "/api/data-plan", "data-plan")
  const dataPlans: any[] = Array.isArray(dataJson?.plan) ? dataJson.plan : []
  fetched += dataPlans.length
  for (const plan of dataPlans) {
    const planId = String(plan?.plan_id ?? "")
    const network = canonicalNetworkLabel(String(plan?.network ?? ""))
    const costKobo = Math.round(parseMySubwalletNaira(plan?.amount) * 100)
    if (!planId || !network || Number.isNaN(costKobo) || costKobo <= 0) {
      skipped++
      continue
    }
    // network_type ("SME" / "GIFTING" / "VTU" / "AWOOF"...) disambiguates
    // otherwise-identical plans, exactly like Inlomax's dataType.
    const label = [plan?.name, plan?.network_type].filter(Boolean).join(" ")
    rows.push({
      serviceType: "data",
      networkOrBiller: network,
      planCode: canonicalizedPlanCode(String(plan?.name ?? ""), network, "data"),
      providerKey: "mysubwallet",
      providerPlanId: planId,
      providerCostKobo: costKobo,
      providerPlanLabel: label || null,
    })
  }

  // b) Cable plans -> provider_plan_mappings (serviceType "cable").
  const cableJson = await mySubwalletCatalogGet(baseUrl, apiKey, "/api/cable-plans", "cable-plans")
  const cablePlans: any[] = Array.isArray(cableJson?.plan) ? cableJson.plan : []
  fetched += cablePlans.length
  for (const plan of cablePlans) {
    const planId = String(plan?.plan_id ?? "")
    const biller = mySubwalletCableLabel(String(plan?.cable_name ?? ""))
    const costKobo = Math.round(parseMySubwalletNaira(plan?.plan_price) * 100)
    if (!planId || !biller || Number.isNaN(costKobo) || costKobo <= 0) {
      skipped++
      continue
    }
    rows.push({
      serviceType: "cable",
      networkOrBiller: biller,
      planCode: canonicalizedPlanCode(String(plan?.plan_name ?? ""), biller, "cable"),
      providerKey: "mysubwallet",
      providerPlanId: planId,
      providerCostKobo: costKobo,
      providerPlanLabel: plan?.plan_name ? String(plan.plan_name) : null,
    })
  }

  // c) Exam bodies -> provider_plan_mappings (serviceType "exam_pin").
  // plan_code MUST be our logical pin type ("registration" /
  // "result_checker") - classifyExamPinType can't read a bare board name,
  // so WAEC/NECO/NABTEB land on "result_checker" (same convention as
  // Inlomax) with the verify-note surfaced to the admin.
  const examJson = await mySubwalletCatalogGet(baseUrl, apiKey, "/api/exam-bodies", "exam-bodies")
  const examBodies: any[] = Array.isArray(examJson?.plan) ? examJson.plan : []
  fetched += examBodies.length
  for (const plan of examBodies) {
    const planId = String(plan?.plan_id ?? "")
    const board = String(plan?.exam_name ?? "").trim().toUpperCase()
    const costKobo = Math.round(parseMySubwalletNaira(plan?.amount) * 100)
    const pinType = classifyExamPinType(String(plan?.exam_name ?? "")) ??
      (["WAEC", "NECO", "NABTEB"].includes(board) ? "result_checker" : null)
    if (!planId || !board || !pinType || Number.isNaN(costKobo) || costKobo <= 0) {
      skipped++
      continue
    }
    rows.push({
      serviceType: "exam_pin",
      networkOrBiller: board,
      planCode: pinType,
      providerKey: "mysubwallet",
      providerPlanId: planId,
      providerCostKobo: costKobo,
      providerPlanLabel: String(plan?.exam_name ?? "") || null,
    })
  }

  // One batched upsert per service type (same perf shape as syncInlomaxPlans),
  // with per-type kept keys for the prune below. Data, cable and exam_pin all
  // arrive from separate endpoints, but each is still a FULL catalog for its
  // type, so per-type pruning is safe.
  const keptByType: Record<string, Set<string>> = {
    data: new Set(),
    cable: new Set(),
    exam_pin: new Set(),
  }
  for (const row of rows) {
    keptByType[row.serviceType]?.add(`${row.networkOrBiller}\u0000${row.planCode}`)
  }
  const written = await batchUpsertPlanMappings(rows, adminUserId, nativeDB)
  created += written.created
  updated += written.updated

  let deleted = 0
  deleted += await prunePlanMappings("data", "mysubwallet", keptByType.data, nativeDB)
  deleted += await prunePlanMappings("cable", "mysubwallet", keptByType.cable, nativeDB)
  deleted += await prunePlanMappings("exam_pin", "mysubwallet", keptByType.exam_pin, nativeDB)

  // d) Credential maps, written merged onto the provider row. A catalog that
  // fails or comes back empty simply yields zero entries for that map (the
  // adapter fails loudly at purchase time with a "run the sync" message), it
  // never wipes what a previous sync wrote.

  // cableProviderIds: /api/cable-providers { provider: [{ id, plan_id, cable_name }] }
  const cableProvidersJson = await mySubwalletCatalogGet(baseUrl, apiKey, "/api/cable-providers", "cable-providers")
  const cableProviders: any[] = Array.isArray(cableProvidersJson?.provider) ? cableProvidersJson.provider : []
  const cableProviderIds: Record<string, string> = {}
  for (const provider of cableProviders) {
    const id = provider?.id
    const name = String(provider?.cable_name ?? "")
    if (id == null || !name) {
      skipped++
      continue
    }
    // Keyed by the letters+digits normalization the adapter reads ("GOTV",
    // "DSTV", "STARTIME"/"STARTIMES" both -> "startime").
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, "")
    cableProviderIds[key === "startimes" ? "startime" : key] = String(id)
  }

  // discoIds: /api/discos { bill: [{ plan_id, disco_name, logo }] }
  const discosJson = await mySubwalletCatalogGet(baseUrl, apiKey, "/api/discos", "discos")
  const discos: any[] = Array.isArray(discosJson?.bill) ? discosJson.bill : []
  const discoIds: Record<string, string> = {}
  for (const disco of discos) {
    const planId = disco?.plan_id
    const code = mySubwalletDiscoCode(String(disco?.disco_name ?? ""))
    if (planId == null || !code) {
      skipped++
      continue
    }
    discoIds[code] = String(planId)
  }

  // bettingBillerIds: /api/betting-billers { data: [{ id, name, ... }] }
  const bettingJson = await mySubwalletCatalogGet(baseUrl, apiKey, "/api/betting-billers", "betting-billers")
  const bettingBillers: any[] = Array.isArray(bettingJson?.data) ? bettingJson.data : []
  const bettingBillerIds: Record<string, string> = {}
  for (const biller of bettingBillers) {
    const id = biller?.id
    const name = String(biller?.name ?? "")
    if (id == null || !name) {
      skipped++
      continue
    }
    // Keyed by the display name ("Bet9ja", "MSport"); the adapter matches
    // case-insensitively with punctuation stripped.
    bettingBillerIds[name] = String(id)
  }

  // airtimeNetworkIds: fixed 1-4, but still confirmed live against
  // /api/networks ({ network: [{ network, plan_id }] }) so a future change
  // on their side is caught by the sync instead of silently wrong.
  const airtimeNetworkIds: Record<string, string> = { mtn: "1", airtel: "2", glo: "3", "9mobile": "4" }
  let airtimeNetworkIdsSynced = 0
  try {
    const networksJson = await mySubwalletCatalogGet(baseUrl, apiKey, "/api/networks", "networks")
    const networks: any[] = Array.isArray(networksJson?.network) ? networksJson.network : []
    for (const entry of networks) {
      const name = String(entry?.network ?? "").toLowerCase().trim()
      const planId = entry?.plan_id
      if (!name || planId == null) continue
      airtimeNetworkIds[name === "9mobile" || name === "9mob" ? "9mobile" : name] = String(planId)
    }
    airtimeNetworkIdsSynced = Object.keys(airtimeNetworkIds).length
  } catch {
    // /api/networks is a nice-to-have confirmation - the fixed map above is
    // already correct, so a failure here never fails the whole sync.
  }

  if (Object.keys(cableProviderIds).length > 0 || Object.keys(discoIds).length > 0 || Object.keys(bettingBillerIds).length > 0) {
    await updateVtuProviderConfig(
      "mysubwallet",
      {
        credentials: {
          ...(Object.keys(cableProviderIds).length ? { cableProviderIds: JSON.stringify(cableProviderIds) } : {}),
          ...(Object.keys(discoIds).length ? { discoIds: JSON.stringify(discoIds) } : {}),
          ...(Object.keys(bettingBillerIds).length ? { bettingBillerIds: JSON.stringify(bettingBillerIds) } : {}),
          ...(airtimeNetworkIdsSynced > 0 ? { airtimeNetworkIds: JSON.stringify(airtimeNetworkIds) } : {}),
        },
      },
      adminUserId,
      nativeDB,
    )
  }

  return {
    fetched,
    created,
    updated,
    skipped,
    deleted,
    cableProviderIdsSynced: Object.keys(cableProviderIds).length,
    discoIdsSynced: Object.keys(discoIds).length,
    bettingBillerIdsSynced: Object.keys(bettingBillerIds).length,
    airtimeNetworkIdsSynced,
    examPinTypeNote: MYSUBWALLET_EXAM_NOTE,
  }
}
