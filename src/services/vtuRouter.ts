// src/services/vtuRouter.ts
// src/services/vtuRouter.ts
// Service abstraction layer — the neutral VTU fallback router.
//
// This is the piece that fulfills "don't hardcode any VTU API." It:
//   1. For plan-coded services (data, cable, exam_pin, and optionally
//      electricity by meter type) where the SAME plan has been mapped
//      to more than one provider (see providerPlanMappings.ts), tries
//      the CHEAPEST enabled provider for that specific plan first,
//      falling through to the next cheapest on failure. This is what
//      lets "MTN 200MB/1-Day is ₦92 on Pairgate vs ₦100 on
//      CheapDataHub" resolve to Pairgate automatically, without the
//      admin having to hand-pick a global priority order that fits
//      every plan at once.
//   2. For anything without plan-specific cost mappings (airtime,
//      betting, an electricity biller with no meter-type mapping, or a
//      data/cable/exam_pin plan nobody has mapped across providers
//      yet), falls back to the admin's configured priority order from
//      config.ts — unchanged behavior.
//   3. Either way, providers are tried SEQUENTIALLY, never in
//      parallel (parallel would risk double-charging the float
//      wallet on two providers for one purchase).
//   4. Logs every attempt (provider tried, result) so the admin
//      provider-health dashboard and the order's audit trail both have
//      full visibility into what happened.
//
// Checkout routes call ONLY this file. They never import a specific
// adapter directly — that would reintroduce the hardcoding this
// architecture exists to avoid.

import { getVtuAdapter } from "@/src/services/providers/vtu/registry"
import { getActiveVtuProviders, getVtuProviderCredentials } from "@/src/services/config"
import { getLivePlanProviderOptions } from "@/src/services/providerPlanMappings"
import { resolveBettingId } from "@/src/services/providers/vtu/mysubwallet"
import { resolveClubkonnectBettingCode } from "@/src/services/providers/vtu/clubkonnect"
import type { VtuPurchaseRequest, VtuPurchaseResult, VtuDeliveredData } from "@/src/services/providers/vtu/types"

const SERVICE_LABEL: Record<string, string> = {
  data: "data plan",
  cable: "cable subscription",
  exam_pin: "exam pin",
  airtime: "airtime top-up",
  electricity: "electricity payment",
  betting: "betting wallet funding",
  epin: "recharge card ePIN",
  bulk_sms: "bulk SMS send",
  esim: "eSIM bundle",
  airtime_to_cash: "airtime to cash conversion",
}

function serviceUnavailableMessage(serviceType: string): string {
  const label = SERVICE_LABEL[serviceType] ?? "service"
  return `This ${label} is not available right now. Please try again shortly or choose another plan.`
}

// Some provider failures aren't "the plan is down" — they're "this plan
// genuinely doesn't apply to this recipient" (an Awoof/promo bundle the
// number isn't segmented into, a plan restricted to a different network
// or subscriber class, etc). Telling the customer to "try again shortly"
// for those is actively misleading: retrying or waiting changes nothing:
// the fix is to pick a different plan for that number. This classifier
// looks at EVERY failed attempt's raw provider message (never shown to
// the customer verbatim — see NOT_ELIGIBLE_MESSAGE below) and, only when
// ALL failed attempts for this order look like the same
// recipient-not-eligible condition, swaps in the more accurate message.
// A single matching attempt among otherwise-generic failures is NOT
// enough: if even one provider failed for an ordinary "unavailable"
// reason, we can't be sure eligibility (vs. stock/outage) is the real
// story, so we fall back to the safe generic message.
const NOT_ELIGIBLE_PATTERNS: RegExp[] = [
  /not eligible/i,
  /not\s+eligib/i,
  /ineligible/i,
  /select a new bundle/i,
  /select.*(different|another).*(bundle|plan)/i,
  /not.*valid.*(for|on).*(this|that).*(number|line|network)/i,
  /does not qualify/i,
  /not qualified/i,
  /awoof/i,
]

const NOT_ELIGIBLE_MESSAGE =
  "This number isn't eligible for this plan. Please choose a different plan for this number."

function looksLikeNotEligible(message: string | undefined | null): boolean {
  if (!message) return false
  return NOT_ELIGIBLE_PATTERNS.some((re) => re.test(message))
}

// Decides the customer-facing message once every candidate has been
// exhausted. Defaults to the existing generic serviceUnavailableMessage;
// only overrides it when every single failed attempt matches the
// not-eligible pattern, so a mixed bag of failures (one eligibility
// rejection, one genuine outage) still gets the safe "try again /
// choose another plan" wording rather than a confident but wrong claim.
function classifyFinalMessage(serviceType: string, attempts: VtuRouterAttemptLog[]): string {
  const failed = attempts.filter((a) => !a.success)
  if (failed.length > 0 && failed.every((a) => looksLikeNotEligible(a.message))) {
    return NOT_ELIGIBLE_MESSAGE
  }
  return serviceUnavailableMessage(serviceType)
}

export interface VtuRouterAttemptLog {
  providerKey: string
  success: boolean
  message: string
  attemptedAt: string
  raw?: unknown
}

export interface VtuRouterResult {
  success: boolean
  // True when the fulfilling provider accepted the request but hasn't
  // confirmed actual delivery yet (e.g. Pairgate's "successful &
  // processing", VTU.ng's "processing-api"). success is also true in
  // this case (the debit is final, a fallback chain must not re-try a
  // provider that already accepted the order) — isPending is the flag
  // that tells purchaseFlow.ts to hold cashback/referral and park the
  // order as "pending" instead of "success" until reconciliation
  // confirms it one way or the other. Always false when success is
  // false.
  isPending: boolean
  providerUsed: string | null
  providerReference: string | null
  message: string
  deliveredData?: VtuDeliveredData
  attempts: VtuRouterAttemptLog[]
  // What providerUsed's mapped cost was for this exact plan, at the
  // moment it was tried — null when there was no cost mapping for the
  // candidate that succeeded (priority-order fallback with no
  // provider_plan_mappings row, or the order failed outright). This is
  // what lets purchaseFlow.ts record real per-order margin instead of
  // only the plan-level pricing-basis estimate.
  providerCostKobo: number | null
}

interface RouteCandidate {
  providerKey: string
  // The plan code to actually send to THIS provider's adapter — either
  // their own mapped provider_plan_id (cost-based route) or our
  // shared planCode unchanged (priority-order fallback route, where
  // no per-provider mapping exists and every adapter is assumed to
  // use the same plan code — true today since all 4 adapters take a
  // provider-specific code anyway and admins are expected to add a
  // mapping once they notice a mismatch).
  planCodeOverride?: string
  // Some providers don't have a distinct plan-id field at all and
  // instead encode "our plan" into their biller/service identifier
  // (e.g. Pairgate's exam_pin has no plan_id — the registration vs.
  // result-checker distinction has to be baked into provider_id
  // itself, like "waec-result-checker" vs "waec-registration"). For
  // those providers, providerPlanId from provider_plan_mappings is
  // used to override networkOrBiller instead of planCode.
  networkOrBillerOverride?: string
  // This candidate's actual mapped provider cost for this plan, when
  // it came from a cost-based (mapped) route — undefined for
  // priority-order fallback candidates with no mapping at all.
  providerCostKobo?: number
}

// Providers whose plan-mapping override target is networkOrBiller
// (their biller/provider-id field) rather than planCode, for exam_pin
// specifically — because their purchase endpoint has no separate
// plan/product-id field to carry the pin type. Pairgate: provider_id.
// VTUGate: product_code (same shape — see vtugate.ts's exam_pin case).
// Inlomax and mySubwallet: their /education (Inlomax serviceID) and
// /api/exam (mySubwallet plan_id) take the exam body id in that same
// "which body" field rather than a plan field.
const EXAM_PIN_NETWORK_OVERRIDE_PROVIDERS = new Set(["pairgate", "vtugate", "inlomax", "mysubwallet"])

// Providers whose plan codes are PROVIDER-SPECIFIC (their own numeric IDs)
// and therefore must NEVER be appended to the unmapped-fallback list below
// — the fallback sends our shared planCode unchanged, which assumes plan
// codes are interchangeable across providers, and for these provider/service
// pairs that assumption is false, producing a guaranteed-reject call (the
// "INVALID_DATAPLAN" symptom: a customer's unmapped data plan would debit,
// get rejected by ClubKonnect, refund, and only then try the provider that
// could actually serve it). Case by case, confirmed against each adapter's
// purchase endpoint:
//   - clubkonnect data:    APIDatabundleV1.asp DataPlan takes ClubKonnect's
//     own numeric PRODUCT_ID (synced by syncClubkonnectDataPlans) — our
//     slug ("1gb-7day-cg") is never a valid DataPlan.
//   - clubkonnect cable:   APICableTVV1.asp Package takes their numeric
//     PACKAGE_ID (synced by syncClubkonnectCablePlans) — same mismatch.
//   - clubkonnect exam_pin: APIWAECV1/APIJAMBV1 ExamType takes their
//     PRODUCT_CODE ("waecdirect", "de", ...) (synced by
//     syncClubkonnectExamPinPrices) — our logical "registration"/
//     "result_checker" is never a valid ExamType.
//   KEPT on the fallback (codes genuinely shared): clubkonnect epin —
//   APIEPINV1 Value is the face value itself ("100"/"200"/"500", the same
//   denomination our planCode carries, and syncClubkonnectEpinPrices stores
//   providerPlanId = planCode); clubkonnect electricity — meter type is the
//   universal "prepaid"/"postpaid" every adapter reads from req.meterType/
//   planCode. Every OTHER provider stays on the fallback exactly as before,
//   for every service: their adapters either share our codes today or fail
//   with their own clean "not mapped — run the plan sync" message.
// A plan WITH an explicit provider_plan_mappings row is unaffected: it
// routes through the mapped branch above, which substitutes the provider's
// own plan ID before the adapter is called.
const PROVIDER_SPECIFIC_PLAN_CODE_PROVIDERS: Record<string, Set<string>> = {
  data: new Set(["clubkonnect"]),
  cable: new Set(["clubkonnect"]),
  exam_pin: new Set(["clubkonnect"]),
}

async function resolveCandidates(req: VtuPurchaseRequest, nativeDB?: any): Promise<RouteCandidate[]> {
  const activeProviders = await getActiveVtuProviders(req.serviceType, nativeDB)

  // Cost-based routing applies to plan-coded services where we
  // actually have a planCode to look up:
  //   - data, cable: admin-defined bundle/package codes
  //   - exam_pin: pin type ("registration" / "result_checker")
  //   - epin: recharge-card denomination ("100" / "200" / "500") —
  //     same neutral treatment as exam_pin: whichever enabled provider
  //     has the cheapest mapped cost for that denomination wins, with
  //     no epin-specific branching anywhere in this file.
  //   - electricity: meter type ("prepaid" / "postpaid") — optional;
  //     most admins leave this unset and electricity falls through to
  //     the priority-order fallback below, same as before.
  if (
    req.planCode &&
    (req.serviceType === "data" ||
      req.serviceType === "cable" ||
      req.serviceType === "exam_pin" ||
      req.serviceType === "epin" ||
      req.serviceType === "electricity")
  ) {
    // getLivePlanProviderOptions already excludes anything the admin
    // has toggled off (vtu_provider_configs.is_enabled) as well as
    // inactive mappings — same source pricingReconcile.ts now reads,
    // so routing and pricing can never see a different set of live
    // providers for the same plan.
    const enabledOptions = await getLivePlanProviderOptions(req.serviceType, req.networkOrBiller, req.planCode, nativeDB)

    if (enabledOptions.length > 0) {
      // getLivePlanProviderOptions already returns cheapest-first. Any
      // enabled provider NOT covered by a mapping is appended after,
      // in admin priority order, as a last-resort fallback using our
      // own planCode (best-effort — may not match that provider's
      // actual plan ID, but better than not trying at all). Providers
      // in PROVIDER_SPECIFIC_PLAN_CODE_PROVIDERS for this service are
      // excluded: their plan codes are provider-specific, so the
      // shared-code fallback is guaranteed to be rejected (see the map's
      // comment — the INVALID_DATAPLAN symptom) and trying it would only
      // debit-refund-retry for nothing.
      const mappedKeys = new Set(enabledOptions.map((o) => o.providerKey))
      const providerSpecific = PROVIDER_SPECIFIC_PLAN_CODE_PROVIDERS[req.serviceType]
      const unmapped = activeProviders.filter(
        (p) => !mappedKeys.has(p.providerKey) && !providerSpecific?.has(p.providerKey),
      )

      return [
        ...enabledOptions.map((o) => {
          if (req.serviceType === "electricity") {
            // meter_type/variation_id is already a universal
            // "prepaid"/"postpaid" string every adapter reads straight
            // from req.meterType — there's no provider-specific code
            // to substitute in, unlike data/cable plan IDs or
            // exam_pin's provider_id. providerPlanId here is used only
            // to pick and cost-rank the provider; it's never sent to
            // the adapter as an override.
            return { providerKey: o.providerKey, providerCostKobo: o.providerCostKobo }
          }
          return req.serviceType === "exam_pin" && EXAM_PIN_NETWORK_OVERRIDE_PROVIDERS.has(o.providerKey)
            ? { providerKey: o.providerKey, networkOrBillerOverride: o.providerPlanId, providerCostKobo: o.providerCostKobo }
            : { providerKey: o.providerKey, planCodeOverride: o.providerPlanId, providerCostKobo: o.providerCostKobo }
        }),
        ...unmapped.map((p) => ({ providerKey: p.providerKey })),
      ]
    }
  }

  // No plan mappings apply — fall back to the admin's configured
  // priority order, unchanged from prior behavior. Plan-coded services
  // still skip provider-specific-plan-code providers (see the map above):
  // with NO mapping at all, our shared code is equally invalid for them,
  // so trying is the same guaranteed reject as the partial-coverage case.
  // Non-plan-coded services (airtime, betting, electricity, ...) have no
  // entry in the map and are filtered exactly as before.
  const providerSpecific = PROVIDER_SPECIFIC_PLAN_CODE_PROVIDERS[req.serviceType]
  return activeProviders
    .filter((p) => !providerSpecific?.has(p.providerKey))
    .map((p) => ({ providerKey: p.providerKey }))
}

// Betting has no planCode, so the per-plan mapping logic data/cable use
// doesn't apply — instead, "does this provider actually offer the platform
// the customer picked?" is answered from each provider's own synced betting
// catalog (the same resolver the adapter will call at purchase time).
//   true  = catalog synced and contains the platform — safe to try.
//   false = catalog synced and does NOT contain it — the provider is
//           guaranteed to reject; skip before calling (mirrors the
//           per-plan mapping skip for data/cable, keyed by platform name
//           instead of plan code) so we never waste a provider call,
//           never debit-refund against a provider that could never serve
//           the order, and the attempts log says "skipped: platform not
//           offered" instead of a cryptic provider error.
//   null  = the provider supports betting but its catalog hasn't been
//           synced (no credentials map at all) — nothing to check, so the
//           candidate stays in and the adapter produces its own clear
//           "run the sync" message, same best-effort treatment as an
//           unmapped data plan.
function bettingPlatformOffered(
  providerKey: string,
  req: VtuPurchaseRequest,
  credentials: Record<string, string>,
): boolean | null {
  switch (providerKey) {
    case "mysubwallet":
      return credentials.bettingBillerIds ? resolveBettingId(req, credentials) != null : null
    case "clubkonnect":
      return credentials.clubkonnectBettingCodes ? resolveClubkonnectBettingCode(req, credentials) != null : null
    default:
      return null
  }
}

export async function executeVtuPurchase(
  req: VtuPurchaseRequest,
  nativeDB?: any,
): Promise<VtuRouterResult> {
  const candidates = await resolveCandidates(req, nativeDB)
  const attempts: VtuRouterAttemptLog[] = []

  if (candidates.length === 0) {
    return {
      success: false,
      isPending: false,
      providerUsed: null,
      providerReference: null,
      message: `No enabled VTU provider supports "${req.serviceType}". An admin must enable at least one provider for this service in the Admin Panel.`,
      attempts,
      providerCostKobo: null,
    }
  }

  for (const candidate of candidates) {
    const adapter = getVtuAdapter(candidate.providerKey)
    if (!adapter) {
      attempts.push({
        providerKey: candidate.providerKey,
        success: false,
        message: "No adapter implementation registered for this provider key",
        attemptedAt: new Date().toISOString(),
      })
      continue
    }

    const credentials = await getVtuProviderCredentials(candidate.providerKey, nativeDB)

    // Betting: skip providers whose synced betting catalog doesn't contain
    // the requested platform BEFORE calling them — a guaranteed rejection
    // would otherwise cost a provider round-trip (and, on some providers, a
    // real wallet debit-and-refund cycle) on the way to the provider that
    // can actually fulfil it. See bettingPlatformOffered above.
    if (req.serviceType === "betting") {
      const offered = bettingPlatformOffered(candidate.providerKey, req, credentials)
      if (offered === false) {
        attempts.push({
          providerKey: candidate.providerKey,
          success: false,
          message: `Skipped: this provider does not offer ${req.networkOrBiller}.`,
          attemptedAt: new Date().toISOString(),
        })
        continue
      }
    }

    const candidateReq: VtuPurchaseRequest = {
      ...req,
      ...(candidate.planCodeOverride ? { planCode: candidate.planCodeOverride } : {}),
      ...(candidate.networkOrBillerOverride ? { networkOrBiller: candidate.networkOrBillerOverride } : {}),
    }

    let result: VtuPurchaseResult
    try {
      result = await adapter.purchase(candidateReq, credentials)
    } catch (err) {
      result = {
        success: false,
        message: err instanceof Error ? err.message : "Unexpected adapter error",
      }
    }

    attempts.push({
      providerKey: candidate.providerKey,
      success: result.success,
      message: result.message,
      attemptedAt: new Date().toISOString(),
      raw: result.raw,
    })

    if (result.success) {
      return {
        success: true,
        isPending: !!result.isPending,
        providerUsed: candidate.providerKey,
        providerReference: result.providerReference ?? null,
        message: result.message,
        deliveredData: result.deliveredData,
        attempts,
        providerCostKobo: candidate.providerCostKobo ?? null,
      }
    }

    // Failed — the loop continues to the next candidate (next
    // cheapest provider, or next priority provider) automatically.
    // This IS the fallback chain; no separate "retry with backup"
    // call is needed.
  }

  return {
    success: false,
    isPending: false,
    providerUsed: null,
    providerReference: null,
    message: classifyFinalMessage(req.serviceType, attempts),
    attempts,
    providerCostKobo: null,
  }
}
