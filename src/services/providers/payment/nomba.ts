// src/services/providers/payment/nomba.ts
// Nomba payment adapter - implements IPaymentProviderAdapter.
//
// ============================================================================
// PRODUCT MODEL: NOMBA CHECKOUT (hosted redirect), NOT Virtual Accounts
// ============================================================================
// ZamoraxPay's Nomba account has Checkout + Bill Payments + Transfers
// product access, but NOT Virtual Accounts - Nomba enables each product
// separately per account (Checkout / Transfers / Virtual accounts / Bill
// payments are distinct products in the dashboard), and a POST to the
// virtual-account endpoint without that product enabled is rejected. The
// earlier Virtual Account build of this adapter (POST /v1/accounts/virtual,
// dedicated NUBAN per user) is therefore REPLACED by Nomba's Checkout
// product, which is the same hosted-redirect model korapay.ts/paystack.ts
// already use: initialize() creates a checkout order and returns Nomba's
// hosted checkoutLink as authorizationUrl; the user pays on Nomba's hosted
// page (card and/or bank transfer, whatever methods are enabled on the
// account) and is redirected back to our callbackUrl. No
// virtualAccount/raw.virtualAccount branch exists anymore - the fund route
// and the funding UI treat Nomba exactly like Korapay/Paystack.
//
// FIELD NAMES / ENDPOINTS below are verified against Nomba's official API
// reference (developer.nomba.com, December 2026) - not guessed:
//   POST /v1/checkout/order                 create a checkout order
//     headers  { Authorization: Bearer <token>, accountId, Content-Type }
//     body     { order: { amount, currency, customerEmail (required),
//                callbackUrl (required), orderReference?, customerId?,
//                orderMetaData?, allowedPaymentMethods? } }
//       - amount is in NAIRA major units (e.g. 10000.00 for ₦10,000),
//         NOT kobo.
//       - orderReference is our own unique id, up to 50 chars; we send
//         the fund route's ZPWF-<uuid> reference, so one funding attempt
//         = one checkout order and verify-by-our-reference works.
//       - RESPONSE QUIRK (documented): the orderReference in the
//         RESPONSE is the Nomba-generated order id (the UUID at the end
//         of the checkoutLink), NOT necessarily the value we sent - we
//         therefore echo OUR OWN reference back as providerReference
//         instead of trusting the response field.
//       - customerId and orderMetaData are "returned / echoed in
//         webhooks" per the create-order reference; their exact nesting
//         inside the webhook payload is not documented, so the webhook
//         route scans for them defensively (see that route).
//     resp     { code: "00", description: "Success",
//                data: { checkoutLink, orderReference } }
//       checkoutLink is the hosted payment page URL to redirect to.
//       Success is code "00"; anything else is an error
//       ({ code: "02", description: "amount can not be null", ... }).
//   GET  /v1/checkout/transaction?idType=ORDER_REFERENCE&id=<our ref>
//                                           fetch a checkout transaction
//     idType ORDER_REFERENCE = look up by OUR orderReference (ORDER_ID
//       would need Nomba's own generated id). Response data:
//       { success (boolean - "true if the transaction is already
//         completed and successful", false otherwise),
//         message,
//         order: { orderId, orderReference, customerId, accountId,
//                  callbackUrl, customerEmail, amount (naira),
//                  currency },
//         transactionDetails: { status: "PENDING" | "PAYMENT
//           SUCCESSFUL" | "FAILED PAYMENT"  (spaces, not underscores),
//           statusCode (empty on non-card rails - the docs explicitly
//           say it cannot be used to confirm a payment), ... },
//         transferDetails: { sessionId, originatorAccountName,
//           originatorAccountNumber, ... }  (transfer rail only),
//         cardDetails: { ... }              (card rail only) }
//   POST /v1/transfers/bank                 payout/disbursement
//     (unchanged from the previous adapter revision - see transfer().)
//
// AMOUNT UNITS: every Nomba amount field is in NAIRA (major units,
// e.g. 120 = ₦120) - the OPPOSITE of this codebase's internal kobo
// convention. All conversions kobo<->naira happen in this adapter; the
// neutral interface stays kobo end to end.
//
// WEBHOOK: checkout payments fire the SAME `payment_success` event as
// every other Nomba inflow ("Card transactions, Virtual account payments
// or PayByTransfer"), signed with the same HMAC scheme - see
// verifyWebhookSignature below (field-position based, event-shape
// agnostic) and app/api/wallet/webhooks/nomba/route.ts for how the
// checkout event is resolved back to a user + funding reference.

import crypto from "crypto"
import { fetchWithRetry } from "@/lib/fetch-with-retry"
import { buildNombaAuthHeaders, NombaCredentialsMissingError } from "@/src/services/providers/nomba-auth"
import type {
  IPaymentProviderAdapter,
  PaymentInitRequest,
  PaymentInitResult,
  PaymentVerifyResult,
  PaymentProviderCredentials,
  TransferRequest,
  TransferResult,
} from "@/src/services/providers/payment/types"

// Nomba's documented success code for the checkout order response.
const NOMBA_SUCCESS_CODE = "00"

export const nombaAdapter: IPaymentProviderAdapter = {
  key: "nomba",
  label: "Nomba",

  /**
   * Checkout-model initialize: creates a hosted checkout order and
   * returns its checkoutLink as authorizationUrl - the exact same shape
   * the Korapay/Paystack adapters produce, so the fund route and the
   * funding UI need no Nomba-specific branching. callbackUrl (from the
   * fund route) is REQUIRED by Nomba and must be valid HTTPS.
   */
  async initialize(req: PaymentInitRequest, credentials: PaymentProviderCredentials): Promise<PaymentInitResult> {
    let auth
    try {
      auth = await buildNombaAuthHeaders(credentials)
    } catch (err) {
      if (err instanceof NombaCredentialsMissingError) {
        return { success: false, message: err.message }
      }
      return { success: false, message: err instanceof Error ? err.message : "Nomba authentication failed" }
    }

    try {
      // The user id and site tag ride along as customerId/orderMetaData
      // (both documented as echoed in webhooks) so the webhook route can
      // resolve the paying user the same way Korapay's metadata.userId
      // does. Neither is required to create an order.
      const userId = typeof req.metadata?.userId === "string" ? req.metadata.userId : ""
      const site = typeof req.metadata?.site === "string" ? req.metadata.site : ""

      const res = await fetchWithRetry(
        `${auth.baseUrl}/v1/checkout/order`,
        {
          method: "POST",
          headers: auth.headers, // already carries Authorization + accountId + Content-Type
          body: JSON.stringify({
            order: {
              // NAIRA major units - the adapter converts kobo -> naira.
              amount: req.amountKobo / 100,
              currency: "NGN",
              customerEmail: req.email,
              callbackUrl: req.callbackUrl,
              // Our ZPWF-<uuid> reference (41 chars, within Nomba's
              // 50-char limit). Unique per funding attempt; reuse of a
              // paid order's reference is rejected by Nomba, and the
              // fund route mints a fresh UUID per attempt anyway.
              orderReference: req.reference,
              ...(userId ? { customerId: userId } : {}),
              ...(site || userId ? { orderMetaData: { ...(site ? { site } : {}), ...(userId ? { userId } : {}) } } : {}),
            },
          }),
        },
        { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
      )
      const json = (await res.json().catch(() => null)) as any

      if (res.ok && json?.code === NOMBA_SUCCESS_CODE && json?.data?.checkoutLink) {
        return {
          success: true,
          authorizationUrl: json.data.checkoutLink,
          // Deliberately OUR reference, not the response's orderReference
          // field: per the create-order docs that field is Nomba's own
          // generated order id, not the value we sent. Our reference is
          // what verify() looks up (idType=ORDER_REFERENCE) and what the
          // pending_wallet_fundings row is keyed on.
          providerReference: req.reference,
          message: "Nomba checkout order created",
          raw: json,
        }
      }

      return {
        success: false,
        message: json?.description ?? json?.message ?? `Nomba checkout order failed (HTTP ${res.status})`,
        raw: json,
      }
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : "Nomba request failed" }
    }
  },

  /**
   * Verify-by-our-reference for the checkout model - the same flow as
   * Korapay/Paystack now, which is the whole point of the move: the
   * funding reference (ZPWF-<uuid>) sent as orderReference is looked up
   * with idType=ORDER_REFERENCE, no virtual-account scan needed. The
   * shared walletFundingVerification service credits what this returns
   * using ZPWF-NOMBA-<reference> - the exact same credit reference the
   * webhook path uses when it recovers our orderReference from the
   * payload - so verify and webhook can never double-credit each other
   * (creditWallet is additionally idempotent on that reference anyway).
   */
  async verify(reference: string, credentials: PaymentProviderCredentials): Promise<PaymentVerifyResult> {
    let auth
    try {
      auth = await buildNombaAuthHeaders(credentials)
    } catch (err) {
      if (err instanceof NombaCredentialsMissingError) {
        return { success: false, status: "failed", message: err.message }
      }
      return { success: false, status: "failed", message: err instanceof Error ? err.message : "Nomba authentication failed" }
    }

    try {
      const res = await fetchWithRetry(
        `${auth.baseUrl}/v1/checkout/transaction?idType=ORDER_REFERENCE&id=${encodeURIComponent(reference)}`,
        { method: "GET", headers: auth.headers },
        { retries: 2, timeoutMs: 10_000 },
      )
      const json = (await res.json().catch(() => null)) as any
      if (!res.ok) {
        // Not-yet-propagated orders (a GET racing the order creation) or
        // transient Nomba errors surface as "pending", keeping the
        // caller's polling/retry loop alive instead of hard-failing it.
        return {
          success: false,
          status: "pending",
          message: json?.description ?? `Nomba checkout transaction fetch failed (HTTP ${res.status})`,
          raw: json,
        }
      }

      const data = json?.data ?? {}
      // Docs: transactionDetails.status is the authoritative field
      // ("statusCode is empty on non-card rails ... cannot be used to
      // confirm a payment - use status instead"). Values carry SPACES
      // ("PAYMENT SUCCESSFUL"); normalize spaces/underscores out before
      // comparing so documentation drift can never break the check.
      const statusNorm = String(data?.transactionDetails?.status ?? "")
        .replace(/[\s_]+/g, "")
        .toUpperCase()

      if (statusNorm === "FAILEDPAYMENT") {
        return { success: false, status: "failed", message: "Nomba checkout payment failed", raw: json }
      }

      if (data?.success !== true && statusNorm !== "PAYMENTSUCCESSFUL") {
        return {
          success: false,
          status: "pending",
          message: data?.message ?? "Nomba checkout payment not completed yet",
          raw: json,
        }
      }

      // Nomba amounts are NAIRA major units - convert to kobo.
      const amountKobo = Math.round(Number(data?.order?.amount ?? 0) * 100)

      return {
        success: true,
        status: "success",
        amountKobo: amountKobo > 0 ? amountKobo : undefined,
        // Our own reference (stable, and the key every other layer uses).
        providerReference: reference,
        message: "Nomba checkout payment verified",
        raw: json,
      }
    } catch (err) {
      return { success: false, status: "failed", message: err instanceof Error ? err.message : "Verification failed" }
    }
  },

  /**
   * Nomba webhook signature verification. TWO provider-specific things
   * the caller must know (both are documented on the route too):
   *
   * 1. `payload` must be the RAW request body string (like Paystack).
   * 2. `signatureHeader` must be a JSON string the route composes from
   *    BOTH Nomba signature headers: {"signature": <nomba-signature
   *    header>, "timestamp": <nomba-timestamp header>}. The neutral
   *    interface only has one signature-header slot, and Nomba's
   *    signature genuinely needs both, so the route packs them - the
   *    interface doc explicitly allows provider-specific second-arg
   *    shapes (Korapay reuses the slot differently).
   *
   * ALGORITHM (from https://developer.nomba.com/docs/api-basics/webhook,
   * "Webhook signature verification", December 2026): HMAC-SHA256 keyed
   * with the webhook SIGNATURE KEY configured when creating the webhook
   * URL on the Nomba dashboard (a separate value from the API
   * clientId/clientSecret), over a colon-joined subset of the payload:
   *
   *   event_type : requestId : merchant.userId : merchant.walletId :
   *   transaction.transactionId : transaction.type : transaction.time :
   *   transaction.responseCode : <nomba-timestamp header>
   *
   * with responseCode "null" normalized to "" (Nomba's own sample code
   * does this), then BASE64-encoded - not hex. Missing payload fields
   * contribute empty strings so events with a trimmed merchant/terminal
   * section still verify. The scheme is field-position based and reads
   * whatever values the payload carries, so it verifies CHECKOUT
   * payment_success events with the exact same code the old Virtual
   * Account events used - no changes were needed for the Checkout move.
   */
  verifyWebhookSignature(payload: string | unknown, signatureHeader: string, credentials: PaymentProviderCredentials): boolean {
    const signatureKey = credentials.webhookSignatureKey || process.env.NOMBA_WEBHOOK_SIGNATURE_KEY
    if (!signatureKey) {
      console.error(
        "[nomba webhook] No webhook signature key configured (admin credentials webhookSignatureKey or NOMBA_WEBHOOK_SIGNATURE_KEY) - cannot verify",
      )
      return false
    }

    let signature = ""
    let timestamp = ""
    try {
      const parsedHeader = JSON.parse(signatureHeader)
      if (parsedHeader && typeof parsedHeader === "object") {
        signature = String(parsedHeader.signature ?? "")
        timestamp = String(parsedHeader.timestamp ?? "")
      }
    } catch {
      // Not JSON: fall back to treating the whole value as the bare
      // signature (timestamp then missing, verification will fail  - 
      // this keeps older callers from crashing, just not passing).
      signature = signatureHeader
    }

    let body: any
    try {
      body = typeof payload === "string" ? JSON.parse(payload) : payload
    } catch {
      return false
    }

    const data = body?.data ?? {}
    const merchant = data.merchant ?? {}
    const transaction = data.transaction ?? {}
    // Nomba's own sample normalizes the literal string "null" (what
    // their backend emits for an empty responseCode on some events)
    // to the empty string before hashing.
    let responseCode = transaction.responseCode
    if (responseCode === undefined || responseCode === null || String(responseCode) === "null") responseCode = ""

    const hashingPayload = [
      String(body?.event_type ?? ""),
      String(body?.requestId ?? body?.request_id ?? ""),
      String(merchant.userId ?? ""),
      String(merchant.walletId ?? ""),
      String(transaction.transactionId ?? ""),
      String(transaction.type ?? ""),
      String(transaction.time ?? ""),
      String(responseCode),
      timestamp,
    ].join(":")

    const computed = crypto.createHmac("sha256", signatureKey).update(hashingPayload).digest("base64")
    try {
      return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(signature))
    } catch {
      // Buffers of different length throw - treat as invalid signature.
      return false
    }
  },

  /**
   * Nomba payout/disbursement (POST /v1/transfers/bank), same neutral
   * shape as Korapay/Paystack's transfer(). NOTE: this is implemented
   * against Nomba's documented Transfers API, but ZamoraxPay's
   * withdrawal-automation path (withdrawals.ts + the admin approve
   * route) is deliberately NOT wired to Nomba in v1: the Transfers
   * product must be enabled on the Nomba account first, and the user
   * only wants Nomba for wallet funding + VTU vending right now.
   * Switching withdrawals over later is a one-line provider-union
   * change in src/services/withdrawals.ts plus the admin approve route.
   */
  async transfer(req: TransferRequest, credentials: PaymentProviderCredentials): Promise<TransferResult> {
    let auth
    try {
      auth = await buildNombaAuthHeaders(credentials)
    } catch (err) {
      if (err instanceof NombaCredentialsMissingError) {
        return { success: false, status: "failed", message: err.message }
      }
      return { success: false, status: "failed", message: err instanceof Error ? err.message : "Nomba authentication failed" }
    }

    try {
      const res = await fetchWithRetry(
        `${auth.baseUrl}/v1/transfers/bank`,
        {
          method: "POST",
          headers: auth.headers,
          body: JSON.stringify({
            amount: req.amountKobo / 100, // Nomba takes NAIRA, we keep kobo internally
            accountNumber: req.accountNumber,
            accountName: req.accountName ?? "ZamoraxPay user",
            bankCode: req.bankCode,
            merchantTxRef: req.reference,
            senderName: "ZamoraxPay",
            narration: req.reason ?? "ZamoraxPay withdrawal",
          }),
        },
        { retries: 1, timeoutMs: 20_000, retryUnsafe: false }, // never auto-retry a money-movement call
      )
      const json = (await res.json().catch(() => null)) as any

      if (res.ok && json?.data) {
        // Documented outflow status enum: SUCCESS and PAYMENT_SUCCESSFUL
        // are final success; NEW / PENDING_PAYMENT / PENDING_BILLING are
        // still processing; PAYMENT_FAILED / REFUND are failures.
        const providerStatus = String(json.data.status ?? "").toUpperCase()
        const status: TransferResult["status"] =
          providerStatus === "SUCCESS" || providerStatus === "PAYMENT_SUCCESSFUL"
            ? "success"
            : providerStatus === "NEW" || providerStatus === "PENDING_PAYMENT" || providerStatus === "PENDING_BILLING"
              ? "pending"
              : "failed"
        return {
          success: status !== "failed",
          status,
          providerTransferReference: json.data.id ?? req.reference,
          message: "Nomba transfer initiated",
          raw: json,
        }
      }

      return { success: false, status: "failed", message: json?.description ?? json?.message ?? "Nomba transfer failed", raw: json }
    } catch (err) {
      return { success: false, status: "failed", message: err instanceof Error ? err.message : "Nomba transfer request failed" }
    }
  },
}
