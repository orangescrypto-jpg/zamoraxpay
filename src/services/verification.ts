// src/services/verification.ts
// Provider-backed checkout verification (Phase 5).
//
// The Buy Cable / Electricity / Betting pages call OUR authenticated API
// routes (see app/api/verify/*) - never the provider directly, and never
// with a provider key in the browser.
//
// Verification is provider-neutral: every enabled provider for the service
// that has a verify endpoint is asked (currently mySubwallet and
// ClubKonnect), whatever its priority. One confirmation is enough. A warning
// is shown only when all of them fail to confirm. This does not affect
// which provider processes the purchase; vtuRouter.ts decides that.
//
// When no enabled provider can verify, the result is { available: false }
// and the pages skip the verified-name banner.

import { getActiveVtuProviders, getVtuProviderCredentials } from "@/src/services/config"
import { verifySmartcard, verifyMeter, verifyBettingAccount } from "@/src/services/providers/vtu/mysubwallet"
import {
  verifyClubkonnectSmartcard,
  verifyClubkonnectMeter,
  verifyClubkonnectBetting,
} from "@/src/services/providers/vtu/clubkonnect"
import type { VtuProviderCredentials } from "@/src/services/providers/vtu/types"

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

type Verifier = (credentials: VtuProviderCredentials) => Promise<{ name: string; address?: string }>

async function verifyWithAny(
  serviceType: "cable" | "electricity" | "betting",
  verifiers: Record<string, Verifier>,
  failureMessage: string,
  nativeDB?: any,
): Promise<VerificationOutcome> {
  const active = (await getActiveVtuProviders(serviceType, nativeDB)).filter((p) => verifiers[p.providerKey])
  if (active.length === 0) return { available: false }

  // Ask them all at once; results keep the admin's priority order.
  const results = await Promise.allSettled(
    active.map(async (p) => verifiers[p.providerKey](await getVtuProviderCredentials(p.providerKey, nativeDB))),
  )
  for (const result of results) {
    if (result.status === "fulfilled") {
      return { available: true, verified: true, name: result.value.name, address: result.value.address }
    }
  }

  // Keep the reasons in the server log; customers get one neutral message.
  results.forEach((result, i) => {
    if (result.status === "rejected") console.warn(`[verify:${serviceType}] ${active[i].providerKey}:`, result.reason)
  })
  return { available: true, verified: false, message: failureMessage }
}

export async function verifySmartcardForCheckout(
  biller: string,
  smartcardNumber: string,
  nativeDB?: any,
): Promise<VerificationOutcome> {
  return verifyWithAny(
    "cable",
    {
      mysubwallet: (c) => verifySmartcard(biller, smartcardNumber, c),
      clubkonnect: (c) => verifyClubkonnectSmartcard(biller, smartcardNumber, c),
    },
    "We could not confirm this smartcard number.",
    nativeDB,
  )
}

export async function verifyMeterForCheckout(
  biller: string,
  meterNumber: string,
  meterType: "prepaid" | "postpaid",
  nativeDB?: any,
): Promise<VerificationOutcome> {
  return verifyWithAny(
    "electricity",
    {
      mysubwallet: (c) => verifyMeter(biller, meterNumber, meterType, c),
      clubkonnect: (c) => verifyClubkonnectMeter(biller, meterNumber, meterType, c),
    },
    "We could not confirm this meter number.",
    nativeDB,
  )
}

export async function verifyBettingForCheckout(
  biller: string,
  customerId: string,
  nativeDB?: any,
): Promise<VerificationOutcome> {
  return verifyWithAny(
    "betting",
    {
      mysubwallet: (c) => verifyBettingAccount(biller, customerId, c),
      clubkonnect: (c) => verifyClubkonnectBetting(biller, customerId, c),
    },
    "We could not confirm this betting account.",
    nativeDB,
  )
}
