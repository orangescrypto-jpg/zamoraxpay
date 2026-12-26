// src/services/verification.ts
// Provider-backed checkout verification (Phase 5).
//
// The Buy Cable / Electricity / Betting pages call OUR authenticated API
// routes (see app/api/verify/*) - never the provider directly, and never
// with a provider key in the browser. This service resolves which provider
// is currently enabled for the service and, when that provider is
// mySubwallet, uses its verification endpoints:
//   GET  /api/cable/cable-validation?cable=&iuc=  -> { status, name }
//   GET  /api/bill/bill-validation?disco=&meter_number=&meter_type=
//                                                 -> { status, customer_name, customer_address }
//   POST /api/verifybetting { betting_id, customer_id }
//                                                 -> { status: true (boolean!), data:{ customer_name } }
//
// GRACEFUL FALLBACK: when mySubwallet is not the active provider for the
// service (another provider is enabled, or none is), verification returns
// { available: false } instead of an error - the pages then simply skip the
// verified-name banner, exactly the behavior those pages had before this
// existed. Only failures from an ACTIVE mySubwallet (wrong smartcard, bad
// meter, unknown betting ID) surface as verification errors.
//
// IMPORTANT: "active" here means mySubwallet is the TOP-PRIORITY provider
// for this service (isPrimary below), not merely one of several enabled
// providers. The purchase itself is routed by vtuRouter.ts in priority
// order, so if a lower-priority provider (e.g. ClubKonnect) is the one
// that will actually process the purchase, running mySubwallet's
// verification first would wrongly block a valid purchase: mySubwallet
// may not have that biller mapped yet, or its own verify call can fail
// for reasons unrelated to whether the account is real. When mySubwallet
// is not primary, verification is skipped entirely (available: false)
// rather than surfaced as a false "could not be verified" error.

import { getActiveVtuProviders, getVtuProviderCredentials } from "@/src/services/config"
import {
  verifySmartcard,
  verifyMeter,
  verifyBettingAccount,
} from "@/src/services/providers/vtu/mysubwallet"

export interface VerificationOutcome {
  // true = a live provider-backed verification ran and returned a name.
  // false = no provider currently offers verification for this service (the
  // UI hides the banner and proceeds as before).
  available: boolean
  verified?: boolean
  name?: string
  address?: string
  message?: string
}

async function activeCredentials(serviceType: "cable" | "electricity" | "betting", nativeDB?: any) {
  const active = await getActiveVtuProviders(serviceType, nativeDB)
  const mySubwallet = active.find((p) => p.providerKey === "mysubwallet")
  if (!mySubwallet) return null
  // Only verify against mySubwallet when it is actually the provider that
  // will process this purchase. Otherwise a lower-priority provider (e.g.
  // ClubKonnect) will be the one billed, and mySubwallet's own verify
  // result - whichever way it goes - has no bearing on that purchase.
  if (active[0]?.providerKey !== "mysubwallet") return null
  const credentials = await getVtuProviderCredentials("mysubwallet", nativeDB)
  return { credentials, isPrimary: true }
}

function failure(message: string): VerificationOutcome {
  return { available: true, verified: false, message }
}

export async function verifySmartcardForCheckout(
  biller: string,
  smartcardNumber: string,
  nativeDB?: any,
): Promise<VerificationOutcome> {
  const resolved = await activeCredentials("cable", nativeDB)
  if (!resolved) return { available: false }
  try {
    const result = await verifySmartcard(biller, smartcardNumber, resolved.credentials)
    return { available: true, verified: true, name: result.name }
  } catch (err) {
    return failure(err instanceof Error ? err.message : "This smartcard number could not be verified")
  }
}

export async function verifyMeterForCheckout(
  biller: string,
  meterNumber: string,
  meterType: "prepaid" | "postpaid",
  nativeDB?: any,
): Promise<VerificationOutcome> {
  const resolved = await activeCredentials("electricity", nativeDB)
  if (!resolved) return { available: false }
  try {
    const result = await verifyMeter(biller, meterNumber, meterType, resolved.credentials)
    return { available: true, verified: true, name: result.name, address: result.address }
  } catch (err) {
    return failure(err instanceof Error ? err.message : "This meter number could not be verified")
  }
}

export async function verifyBettingForCheckout(
  biller: string,
  customerId: string,
  nativeDB?: any,
): Promise<VerificationOutcome> {
  const resolved = await activeCredentials("betting", nativeDB)
  if (!resolved) return { available: false }
  try {
    const result = await verifyBettingAccount(biller, customerId, resolved.credentials)
    return { available: true, verified: true, name: result.name }
  } catch (err) {
    return failure(err instanceof Error ? err.message : "This betting account could not be verified")
  }
}
