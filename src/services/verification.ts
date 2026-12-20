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
  const credentials = await getVtuProviderCredentials("mysubwallet", nativeDB)
  return { credentials, isPrimary: active[0]?.providerKey === "mysubwallet" }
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
