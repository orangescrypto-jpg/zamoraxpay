// src/services/walletFundingVerification.ts
// Shared "actively verify a wallet funding and credit the wallet if it
// succeeded" logic, extracted so it can be called from two places
// without duplicating it:
//   1. app/api/wallet/fund/verify/route.ts — the existing redirect-
//      triggered verify-on-return flow (user actually landed back on
//      /wallet?funding=complete&reference=...) AND the Nomba bank-
//      transfer panel's polling (same endpoint, no redirect involved).
//   2. app/api/wallet/fund/reconcile/route.ts — the abandoned-tab
//      safety net, triggered by a plain /wallet page load, for
//      payments whose redirect never happened at all.
//
// Idempotent: creditWallet() enforces uniqueness on `reference`
// (wallet_transactions.reference UNIQUE), so calling this twice for
// the same underlying payment — from verify, from reconcile, or from
// the webhook — can only ever credit the wallet once.

import { korapayAdapter } from "@/src/services/providers/payment/korapay"
import { nombaAdapter } from "@/src/services/providers/payment/nomba"
import { d1Query } from "@/lib/d1"
import { getPaymentProviderCredentials } from "@/src/services/config"
import { creditWallet } from "@/src/services/wallet"
import { recordFundingSource, extractKorapayFundingSource } from "@/src/services/fundingSource"
import { awardDepositBonusForFunding } from "@/src/services/depositBonus"
import { applyKorapayChargeForFunding } from "@/src/services/korapayCharge"
import { resolvePendingWalletFunding } from "@/src/services/pendingWalletFundings"

export type VerifyAndCreditResult =
  | { status: "pending" }
  | { status: "failed" }
  | { status: "success"; newBalanceKobo: number }

export async function verifyKorapayFundingAndCredit(
  userId: string,
  reference: string,
  source: "verify-on-return" | "reconcile-abandoned-tab",
): Promise<VerifyAndCreditResult> {
  const credentials = await getPaymentProviderCredentials("korapay")
  const result = await korapayAdapter.verify(reference, credentials)

  if (result.status === "pending") {
    return { status: "pending" }
  }

  if (result.status === "failed" || !result.success) {
    return { status: "failed" }
  }

  if (!result.amountKobo) {
    return { status: "pending" }
  }

  const eventReference = `ZPWF-KORAPAY-${result.providerReference ?? reference}`

  const { newBalanceKobo } = await creditWallet({
    userId,
    amountKobo: result.amountKobo,
    type: "funding",
    reference: eventReference,
    providerReference: result.providerReference ?? reference,
    metadata: { provider: "korapay", source },
  })

  // Best-effort side effects — none of these should block the credit
  // itself, which already succeeded above.
  resolvePendingWalletFunding(reference).catch((err) =>
    console.error(`[${source}] Failed to mark pending funding resolved (non-fatal):`, reference, err),
  )

  const fundingSource = extractKorapayFundingSource(result.raw)
  recordFundingSource(userId, "korapay", fundingSource).catch((err) =>
    console.error(`[${source}] Funding source recording failed:`, err),
  )

  awardDepositBonusForFunding({
    userId,
    depositAmountKobo: result.amountKobo,
    fundingReference: eventReference,
  }).catch((err) => console.error(`[${source}] Deposit bonus award failed:`, err))

  applyKorapayChargeForFunding({
    userId,
    depositAmountKobo: result.amountKobo,
    fundingReference: eventReference,
  }).catch((err) => console.error(`[${source}] Korapay charge deduction failed:`, err))

  return { status: "success", newBalanceKobo }
}

/**
 * Nomba variant: verifies a bank-transfer funding attempt by scanning
 * the user's dedicated virtual account for inflows since the attempt
 * was created (see nombaAdapter.verify for why a VA transfer cannot be
 * looked up by our reference the way a Korapay charge can). Credits
 * each uncredited inflow with the exact same reference the Nomba
 * webhook uses (ZPWF-NOMBA-<sessionId>), so the two paths can never
 * double-credit each other.
 *
 * The webhook remains the PRIMARY crediting path for Nomba (it fires
 * the moment the transfer lands, even with no tab open); this function
 * is what the bank-transfer panel's polling and the abandoned-tab
 * reconcile check call so the wallet updates without waiting for or
 * trusting the webhook alone.
 */
export async function verifyNombaFundingAndCredit(
  userId: string,
  reference: string,
  source: "verify-on-return" | "reconcile-abandoned-tab",
): Promise<VerifyAndCreditResult> {
  const credentials = await getPaymentProviderCredentials("nomba")
  const result = await nombaAdapter.verify(reference, credentials)

  if (result.status === "pending") {
    return { status: "pending" }
  }

  if (result.status === "failed" || !result.success) {
    return { status: "failed" }
  }

  const details = (result.raw ?? {}) as { alreadyCredited?: boolean; sessionId?: string }

  // Every inflow for this attempt is already credited (typically: the
  // webhook got there first). Report the current balance, credit
  // nothing.
  if (details.alreadyCredited) {
    const wallet = await d1Query("SELECT balance_kobo FROM wallets WHERE user_id = ?", [userId]).catch(() => null)
    const balance = wallet?.results?.[0]?.balance_kobo
    return typeof balance === "number" ? { status: "success", newBalanceKobo: balance } : { status: "pending" }
  }

  if (!result.amountKobo || !result.providerReference) {
    return { status: "pending" }
  }

  // Same reference format the Nomba webhook handler uses for the same
  // transfer (eventId === sessionId), so this is idempotent against it.
  const eventReference = `ZPWF-NOMBA-${result.providerReference}`

  const { newBalanceKobo } = await creditWallet({
    userId,
    amountKobo: result.amountKobo,
    type: "funding",
    reference: eventReference,
    providerReference: result.providerReference,
    metadata: { provider: "nomba", source },
  })

  // Best-effort side effects - none of these should block the credit
  // itself, which already succeeded above.
  resolvePendingWalletFunding(reference).catch((err) =>
    console.error(`[${source}] Failed to mark pending funding resolved (non-fatal):`, reference, err),
  )

  // Nomba's VA transaction LIST response exposes the sender's name and
  // bank but not their account number (the webhook payload is the only
  // place the payer's accountNumber appears), so no funding source is
  // recordable on this path - the webhook records it instead.
  awardDepositBonusForFunding({
    userId,
    depositAmountKobo: result.amountKobo,
    fundingReference: eventReference,
  }).catch((err) => console.error(`[${source}] Deposit bonus award failed:`, err))

  applyKorapayChargeForFunding({
    userId,
    depositAmountKobo: result.amountKobo,
    fundingReference: eventReference,
  }).catch((err) => console.error(`[${source}] Korapay charge deduction failed:`, err))

  return { status: "success", newBalanceKobo }
}
