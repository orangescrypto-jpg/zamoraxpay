// app/api/wallet/fund/route.ts
// Initializes a wallet-funding payment. The client may pass a
// `provider` key (e.g. "korapay" or "nomba") to choose which enabled
// provider to use - see the `provider` select the funding UI now
// shows. When no provider is specified (or the requested one isn't
// enabled), falls back to looping through providers in admin-configured
// priority order, same as before.
//
// RESPONSE SHAPE BRANCHING (Nomba): the loop below no longer assumes
// every provider's initialize() returns an authorizationUrl. Korapay/
// Paystack use the hosted-checkout redirect model and do; Nomba's
// Virtual Account model does not - its initialize() puts the user's
// dedicated bank account details into result.raw.virtualAccount
// instead (see src/services/providers/payment/nomba.ts). The route
// branches on exactly that: an authorizationUrl produces the redirect
// response, a virtualAccount produces
//   { provider: "nomba", virtualAccount: { accountNumber, bankName,
//     accountName }, reference }
// which the funding UI renders as a "Bank Transfer" panel with a
// copy-to-clipboard affordance and a polling "I've made the transfer"
// state instead of a redirect. Callers must branch on
// `virtualAccount` / `authorizationUrl` presence, not on provider key.
//
// Also records the attempt in pending_wallet_fundings BEFORE handing
// the user off to the provider's checkout page (or, for Nomba, before
// they go make the transfer). This is what lets
// GET /api/wallet/fund/reconcile (called on a plain /wallet page load,
// not just the funding=complete redirect) find and re-verify a payment
// whose tab the user closed or abandoned before the redirect ever
// happened - see migrations/2026-10-pending-wallet-fundings.sql. The
// insert runs for the VA flow too, even though there is no redirect:
// the reference is what Nomba's verify-by-reference path (nombaAdapter
// .verify) resolves, for both the funding panel's polling and the
// abandoned-tab reconcile check.

import { NextRequest, NextResponse } from "next/server"
import { randomUUID } from "crypto"
import { requireAuth } from "@/lib/auth-server"
import { d1Query } from "@/lib/db"
import { getActivePaymentProviders, getPaymentProviderCredentials } from "@/src/services/config"
import { getPaymentAdapter } from "@/src/services/providers/payment/registry"
import type { NombaVirtualAccountDetails } from "@/src/services/providers/payment/nomba"

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  try {
    const { amountKobo, provider: requestedProviderKey } = await req.json()
    if (!amountKobo || amountKobo < 10000) {
      // Minimum ₦100 funding, matches typical gateway minimums
      return NextResponse.json({ error: "Minimum funding amount is ₦100" }, { status: 400 })
    }

    const userResult = await d1Query("SELECT email, phone, full_name FROM users WHERE id = ?", [auth.uid])
    const user = userResult.results?.[0]
    if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 })

    const providers = await getActivePaymentProviders()
    if (providers.length === 0) {
      return NextResponse.json(
        { error: "No payment provider is currently enabled. Please contact support." },
        { status: 503 },
      )
    }

    const reference = `ZPWF-${randomUUID()}`
    const email = user.email

    // If the user picked a specific provider in the funding UI, try
    // only that one (as long as it's actually enabled) - we don't want
    // to silently fall back to a different gateway than the one they
    // selected, e.g. a user choosing "Bank Transfer (Nomba)" ending up
    // redirected to a Korapay hosted checkout instead. Otherwise, fall
    // back to the previous behavior: try providers in admin-configured
    // priority order until one initializes successfully. (Funding
    // initialization, unlike VTU purchase, is safe to attempt
    // sequentially the same way - no float is spent until the user
    // actually completes payment on the provider's page or makes their
    // bank transfer.)
    const orderedProviders =
      typeof requestedProviderKey === "string" && requestedProviderKey
        ? providers.filter((p) => p.providerKey === requestedProviderKey)
        : providers

    if (orderedProviders.length === 0 && typeof requestedProviderKey === "string" && requestedProviderKey) {
      return NextResponse.json(
        { error: "The selected payment method is not currently available. Please choose another." },
        { status: 400 },
      )
    }

    // Each provider's own failure reason, collected so the final 502 says
    // WHY initialization failed (e.g. "nomba: Nomba credentials not
    // configured: need accountId, clientId and clientSecret..." or a
    // token-issue 401) instead of leaving the user with an opaque dead end.
    const failures: string[] = []

    for (const provider of orderedProviders) {
      const adapter = getPaymentAdapter(provider.providerKey)
      if (!adapter) continue

      const credentials = await getPaymentProviderCredentials(provider.providerKey)
      const result = await adapter.initialize(
        {
          amountKobo,
          email,
          reference,
          callbackUrl: `${process.env.NEXT_PUBLIC_APP_URL}/wallet?funding=complete&reference=${reference}`,
          metadata: {
            userId: auth.uid,
            fullName: user.full_name,
            // Since Korapay/Paystack are shared with Zamorax Marketplace
            // on the same account, this tag is what lets you filter
            // ZamoraxPay's transactions in the dashboard, and - more
            // importantly - is checked by our webhook handler so a
            // Marketplace event never gets processed as a ZamoraxPay one.
            // (Nomba's VA model has no metadata at all; its webhook
            // resolves the user by receiving account number instead.)
            site: process.env.NEXT_PUBLIC_SITE_TAG || "zamoraxpay.com.ng",
          },
        },
        credentials,
      )

      if (!result.success) {
        // Log AND collect the provider's own reason - this is what makes
        // "picked Nomba, nothing happened" diagnosable from the funding
        // UI alone instead of requiring server-log access.
        console.error(`[wallet/fund] ${provider.providerKey} initialize failed: ${result.message}`)
        failures.push(`${provider.providerKey}: ${result.message}`)
        continue
      }

      if (result.success) {
        // Best-effort: if this write fails, the payment can still be
        // completed and credited normally via the webhook or the
        // funding=complete redirect flow - it just won't be eligible
        // for the abandoned-tab reconciliation check below. Never
        // block the user's checkout redirect (or the bank-transfer
        // panel) on this.
        try {
          await d1Query(
            `INSERT INTO pending_wallet_fundings (reference, user_id, provider, amount_kobo, status)
             VALUES (?, ?, ?, ?, 'pending')`,
            [reference, auth.uid, provider.providerKey, amountKobo],
          )
        } catch (err) {
          console.error("[wallet/fund] Failed to record pending funding (non-fatal):", reference, err)
        }

        // Branch 1: Nomba (Virtual Account model) - no redirect exists.
        // Hand the dedicated account details back for display instead.
        const virtualAccount = (result.raw as { virtualAccount?: NombaVirtualAccountDetails } | undefined)?.virtualAccount
        if (!result.authorizationUrl && virtualAccount?.accountNumber) {
          return NextResponse.json({
            provider: provider.providerKey,
            virtualAccount: {
              accountNumber: virtualAccount.accountNumber,
              bankName: virtualAccount.bankName,
              accountName: virtualAccount.accountName,
            },
            reference,
          })
        }

        // Branch 2: hosted-checkout model (Korapay/Paystack).
        return NextResponse.json({
          provider: provider.providerKey,
          authorizationUrl: result.authorizationUrl,
          reference,
        })
      }
    }

    // Append each provider's own failure reason so the funding UI shows
    // the actual cause (credentials missing, token rejected, VA creation
    // declined, ...) rather than an unactionable generic message.
    const detail = failures.length > 0 ? ` (${failures.join("; ")})` : ""
    return NextResponse.json(
      { error: `Unable to initialize payment with any available provider${detail}` },
      { status: 502 },
    )
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Wallet funding failed" }, { status: 500 })
  }
}
