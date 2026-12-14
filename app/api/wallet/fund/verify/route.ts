// app/api/wallet/fund/verify/route.ts
// Safety net for wallet funding. The provider webhook is the primary
// path that credits a wallet, but webhooks can arrive a few seconds
// after the user is redirected back - or, less commonly, may not
// arrive at all (misconfigured URL, dropped request, etc). This route
// lets the frontend actively confirm a payment and credit the wallet
// itself if the webhook hasn't landed yet.
//
// Two callers today:
//   1. The funding=complete redirect flow (Korapay/Paystack/Nomba -
//      every provider uses the hosted-checkout redirect model now).
//   2. The abandoned-tab reconcile check for the same flow - same
//      endpoint, because the polling logic (backoff, stop-on-success)
//      is identical; only the verify-against-provider call differs,
//      and that is branched here on the pending funding attempt's
//      recorded provider, not hardcoded.
//
// Safe to call repeatedly: creditWallet() is idempotent per
// `reference`, and each provider's verify path uses the exact same
// reference format its webhook uses, so this never double-credits a
// payment the webhook already processed (and vice versa).
//
// For the redirect flow the user actually returns to
// /wallet?funding=complete&reference=... - see
// app/api/wallet/fund/reconcile/route.ts for the case where the user
// closes/abandons the checkout tab and never comes back to that URL
// at all. Both share the same verify-and-credit logic in
// src/services/walletFundingVerification.ts.

import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"
import { verifyKorapayFundingAndCredit, verifyNombaFundingAndCredit } from "@/src/services/walletFundingVerification"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const reference = req.nextUrl.searchParams.get("reference")
  if (!reference) {
    return NextResponse.json({ error: "reference is required" }, { status: 400 })
  }

  // Which provider was this reference created with? The fund route
  // records that on every attempt. A missing row falls through to the
  // Korapay path so pre-existing references keep working; Paystack has
  // no verify-by-reference path wired up (same limitation as the
  // reconcile route) and its references simply never resolve here.
  const pendingResult = await d1Query("SELECT provider FROM pending_wallet_fundings WHERE reference = ? LIMIT 1", [
    reference,
  ]).catch(() => null)
  const provider = pendingResult?.results?.[0]?.provider

  if (provider === "nomba") {
    const result = await verifyNombaFundingAndCredit(auth.uid, reference, "verify-on-return")
    return NextResponse.json(result)
  }

  const result = await verifyKorapayFundingAndCredit(auth.uid, reference, "verify-on-return")
  return NextResponse.json(result)
}
