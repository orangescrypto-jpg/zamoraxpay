// lib/dataPlanHelpers.ts
// Shared data-plan display helpers, extracted from the Data page so the gift
// DataPlanPicker renders plans EXACTLY the same way (same labels, same
// validity buckets, same Best Value logic). The Data page imports these from
// here now; its behavior is unchanged.
//
// Plan codes are the canonical keys produced by canonicalPlanKey()
// (see src/services/planNormalization.ts) - e.g. "5000mb-1d-awoof",
// "500mb-7d", "1000mb-1d-social+binge". Category (gifting/awoof/cg/
// sme) is an internal routing detail and is dropped from the group
// label - it's shown separately as a sub-option instead, never silently
// hidden. Bundle tags (social/binge/youtube/night) ARE shown in the
// label - they mean a genuinely different, restricted product the
// customer should know about before buying. Size converts MB -> GB
// above 1000MB.

export interface PlanVariant {
  planCode: string
  category: string
  priceKobo: number
}

export interface PlanGroup {
  groupKey: string
  cheapestPriceKobo: number
  variants: PlanVariant[]
}

export const BUNDLE_TAG_LABELS: Record<string, string> = {
  social: "Social",
  binge: "Binge",
  youtube: "YouTube",
  night: "Night",
  new_activation: "New Activation",
  campus: "Campus Booster",
  tiktok: "TikTok",
}
const KNOWN_BUNDLE_TAGS = new Set(Object.keys(BUNDLE_TAG_LABELS))
export const CATEGORY_LABELS: Record<string, string> = {
  standard: "Standard",
  gifting: "Gifting",
  awoof: "Awoof",
  cg: "CG",
  cg_lite: "CG Lite",
  sme: "SME",
  corporate: "Corporate",
  direct: "Direct",
}
export function categoryLabel(category: string): string {
  return CATEGORY_LABELS[category] ?? category.charAt(0).toUpperCase() + category.slice(1)
}

// Validity-bucket tabs shown above the plan picker, same idea as
// Pairgate's own Daily/Weekly/Monthly/Yearly split. Buckets are
// derived purely from the validity already encoded in each group's
// plan_code (via the leading "<size>mb-<days>d" shape canonicalPlanKey
// produces) - no new data, no server change, just a client-side
// re-bucketing of what listPlanGroups already returns. "Hot Data"
// (Pairgate's default landing tab) isn't reproduced here since it's
// a provider-curated/promoted subset, not a validity bucket; every
// plan is reachable from exactly one of the four tabs below by its
// real validity, so nothing is hidden.
export type ValidityBucket = "daily" | "weekly" | "monthly" | "yearly"
export const BUCKET_LABELS: Record<ValidityBucket, string> = {
  daily: "Daily",
  weekly: "Weekly",
  monthly: "Monthly",
  yearly: "Yearly",
}
export const BUCKET_ORDER: ValidityBucket[] = ["daily", "weekly", "monthly", "yearly"]

// Pulls the validity-day count out of a group's own plan_code, the
// same "<size>mb-<days>d..." shape labelFromPlanCode already parses
// (and the "<family>-<days>d..." shape for named plan families like
// Collabo). Returns null when the code doesn't carry a parseable day
// count at all - those groups fall back to "daily" (see bucketFor)
// rather than being silently dropped from every tab.
export function validityDaysFromPlanCode(code: string): number | null {
  const match = code.match(/-(\d+)d(?:-[a-z0-9_+]+)*$/i) ?? code.match(/^(?:\d+mb|[a-z][a-z0-9]*)-(\d+)d/i)
  if (!match) return null
  return parseInt(match[1], 10)
}

// Boundaries mirror common Nigerian VTU provider conventions (Pairgate
// included): 1-6 days = Daily, 7-27 = Weekly, 28-89 = Monthly, 90+ =
// Yearly. A 7-day plan reads as "Weekly" to a customer even though
// it's also "7 days", so the cut sits at 7, not "over 7".
export function bucketFor(days: number | null): ValidityBucket {
  if (days === null) return "daily"
  if (days < 7) return "daily"
  if (days < 28) return "weekly"
  if (days < 90) return "monthly"
  return "yearly"
}

// Last-resort formatter for a plan_code that didn't match either
// canonical shape below (e.g. a stale pre-normalization row still
// pending the plan-code migration, or a label the normalizer
// genuinely couldn't parse confidently). Never shows the raw
// hyphenated slug verbatim - title-cases it into something readable
// instead, so "200-mb-14-days-sme" reads as "200 Mb 14 Days Sme"
// rather than exposing internal formatting to the customer.
function titleCaseFallback(code: string): string {
  return code
    .split("-")
    .filter(Boolean)
    .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1))
    .join(" ")
}

export function labelFromPlanCode(code: string): string {
  // Speed ("50mbps-30d-gifting") and voice minute ("150min-30d-gifting")
  // plans: the number is part of the product name, not a data size.
  const familyMatch = code.match(/^(\d+)(mbps|min)-(\d+)d((?:-[a-z_+]+)*)$/i)
  if (familyMatch) {
    const [, famNumStr, famUnit, famDaysStr, famSuffix] = familyMatch
    const famNum = parseInt(famNumStr, 10)
    const famDays = parseInt(famDaysStr, 10)
    const famSize = famUnit.toLowerCase() === "mbps" ? `${famNum}Mbps` : `${famNum} mins`
    const famDayLabel = famDays === 1 ? "1 day" : `${famDays} days`
    const famBundles = (famSuffix ? famSuffix.split("-").filter(Boolean) : []).filter(
      (s) => s.includes("+") || KNOWN_BUNDLE_TAGS.has(s),
    )
    const famBundleLabel = famBundles.length
      ? " (" +
        famBundles
          .flatMap((s) => s.split("+"))
          .map((t) => BUNDLE_TAG_LABELS[t] ?? t)
          .join(" + ") +
        ")"
      : ""
    return `${famSize} - ${famDayLabel}${famBundleLabel}`
  }
  const match = code.match(/^(\d+)mb-(\d+)d((?:-[a-z_+]+)*)$/i)
  if (!match) return titleCaseFallback(code)
  const [, sizeMBStr, daysStr, suffixPart] = match
  const sizeMB = parseInt(sizeMBStr, 10)
  const days = parseInt(daysStr, 10)
  const sizeLabel =
    sizeMB >= 1000 && sizeMB % 1000 === 0
      ? `${sizeMB / 1000}GB`
      : sizeMB >= 1000
        ? `${(sizeMB / 1000).toFixed(1)}GB`
        : `${sizeMB}MB`
  const dayLabel = days === 1 ? "1 day" : `${days} days`
  // Suffix segments after size/validity are category (internal,
  // dropped here - shown as a sub-option instead) and/or bundle tags
  // (shown - a genuinely different, restricted product). A "+"-joined
  // segment is always bundle tags.
  const CATEGORY_KEYS = new Set(["gifting", "awoof", "cg", "cg_lite", "sme", "corporate", "direct", "standard"])
  const segments = suffixPart ? suffixPart.split("-").filter(Boolean) : []
  const bundleParts = segments.filter((s) => s.includes("+") || (KNOWN_BUNDLE_TAGS.has(s) && !CATEGORY_KEYS.has(s)))
  const bundleLabel = bundleParts.length
    ? " (" +
      bundleParts
        .flatMap((s) => s.split("+"))
        .map((t) => BUNDLE_TAG_LABELS[t] ?? t)
        .join(" + ") +
      ")"
    : ""
  return `${sizeLabel} - ${dayLabel}${bundleLabel}`
}

// MB size of a canonical plan code (the leading "<N>mb" segment), for the
// PlanCard price-per-GB "Best value" computation. Null when the code does
// not encode a size.
export function sizeMbFromPlanCode(code: string): number | null {
  const match = code.match(/^(\d+)mb-/i)
  return match ? parseInt(match[1], 10) : null
}

// Validity chip text for a PlanCard from the canonical "<N>d" segment.
export function validityChipFromPlanCode(code: string): string | null {
  const match = code.match(/-(\d+)d(?:-[a-z0-9_+]+)*$/i)
  if (!match) return null
  const days = parseInt(match[1], 10)
  return days === 1 ? "1 day" : `${days} days`
}

// groupKey is shaped "<network>:<base-plan-code>" (see
// listPlanGroups/splitPlanCodeForGrouping in pricing.ts) - validity
// lives in the part after the colon, so strip the network prefix
// before parsing days out of it.
export function bucketOfGroupSafe(g: PlanGroup): ValidityBucket {
  const codePart = g.groupKey.includes(":") ? g.groupKey.split(":").slice(1).join(":") : g.groupKey
  return bucketFor(validityDaysFromPlanCode(codePart))
}

// Only plans currently available to buy: filters out any group/variant
// combination whose plan code has no live variant set. (listPlanGroups
// already returns only priced rows; this guard keeps stale cached groups
// with empty variant lists from rendering an unselectable card.)
export function availableGroups(groups: PlanGroup[]): PlanGroup[] {
  return groups.filter((g) => g.variants.length > 0)
}
