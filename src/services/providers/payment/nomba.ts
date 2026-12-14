// src/services/providers/payment/nomba.ts
// Nomba payment adapter - implements IPaymentProviderAdapter.
//
// ============================================================================
// HOW THIS ADAPTER DIFFERS FROM KORAPAY/PAYSTACK (READ BEFORE EDITING)
// ============================================================================
// Korapay and Paystack use the "hosted checkout redirect" model: their
// initialize() returns an authorizationUrl and the user is redirected
// away to pay. Nomba's Virtual Account model is FUNDAMENTALLY different:
// there is NO redirect at all. Instead, Nomba issues a persistent
// dedicated NUBAN bank account (a "virtual account") that the customer
// transfers money into from their own banking app, any time, any amount.
// Nomba then fires a payment_success webhook for every inflow
// (https://developer.nomba.com/docs/api-basics/webhook).
//
// This adapter implements the "static/reusable VA per user" model
// (Option 1 in the integration design): the FIRST funding attempt
// creates ONE permanent virtual account for the user (persisted in the
// user_virtual_accounts table), and every later funding attempt simply
// returns that same account. "Fund my wallet" becomes "transfer any
// amount, any time, to your dedicated account". Option 2's
// per-transaction dynamic VA flow is intentionally NOT built here  - 
// Nomba's API supports it (expiryDate/expectedAmount on account
// creation) but a provider that ONLY supports dynamic VAs would need
// its own adapter anyway.
//
// CONSEQUENCES FOR THE CALLERS (both are provider-branching already):
//   - app/api/wallet/fund/route.ts checks the initialize() result: when
//     raw.virtualAccount is present there is no authorizationUrl, and
//     the route responds with { provider, virtualAccount, reference }
//     instead of { authorizationUrl }.
//   - The wallet funding UI (app/(dashboard)/wallet/page.tsx) renders a
//     "Bank Transfer" panel with copyable account details and polls the
//     fund/verify endpoint until the webhook lands, instead of
//     redirecting to a checkout page.
//   - The webhook route (app/api/wallet/webhooks/nomba/route.ts)
//     resolves the paying user by looking up the RECEIVING virtual
//     account number in user_virtual_accounts - Nomba VA transfers do
//     not carry a metadata.userId the way a hosted-checkout
//     initialize() call does. This is the key architectural difference
//     from the Korapay/Paystack webhook flow.
//
// FIELD NAMES / ENDPOINTS below are verified against Nomba's current
// official API reference (developer.nomba.com, OpenAPI spec at
// github.com/kudi-inc/vendor-openapi-spec, December 2026) - not guessed:
//   POST /v1/accounts/virtual            create a virtual account
//     body  { accountRef (16-64 chars, our own unique reference),
//             accountName (8-64 chars, the account holder name) }
//     resp  data.{ accountRef, accountName, bankAccountNumber,
//                  bankAccountName, bankName, ... }
//   GET  /v1/accounts/virtual/{accountRef}   fetch one virtual account
//   GET  /v1/transactions/virtual?virtual_account=<NUBAN>
//                                         list a VA's transactions
//     resp  data.results[].{ id, status (SUCCESS | PENDING_BILLING |
//                  REFUND | CANCELLED | PAYMENT_FAILED |
//                  REVERSED_BY_VENDOR), amount (NAIRA string),
//                  type ("vact_transfer" for inflows), timeCreated,
//                  sessionId (NIP session id, unique per transfer),
//                  senderName, bankName, entryType ("CREDIT"), ... }
//   POST /v1/transfers/bank              payout/disbursement (Transfers
//     body  { amount (NAIRA), accountNumber, accountName, bankCode,
//             merchantTxRef, senderName, narration? }
//     resp  data.{ id, status: NEW | PENDING_PAYMENT |
//                  PAYMENT_SUCCESSFUL | PAYMENT_FAILED |
//                  PENDING_BILLING | SUCCESS | REFUND }
// AMOUNT UNITS: every Nomba amount field is in NAIRA (major units,
// e.g. 120 = ₦120) - the OPPOSITE of this codebase's internal kobo
// convention. All conversions kobo<->naira happen in this adapter; the
// neutral interface stays kobo end to end.

import crypto, { randomUUID } from "crypto"
import { fetchWithRetry } from "@/lib/fetch-with-retry"
import { d1Query } from "@/lib/d1"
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

// The shape this adapter puts into PaymentInitResult.raw on success.
// The fund route + funding UI read `virtualAccount` from it to render
// the bank-transfer panel instead of redirecting.
export interface NombaVirtualAccountDetails {
  accountNumber: string
  accountName: string
  bankName: string
  /** Nomba's own accountRef - the reference we assigned at creation. */
  accountReference: string
}

// Shape this adapter puts into PaymentVerifyResult.raw, so the shared
// verify-and-credit service can tell "there is a new transfer to
// credit" apart from "every transfer for this funding attempt is
// already credited" (creditWallet is idempotent, but the verify route
// still needs to know whether to credit or just report the balance).
export interface NombaVerifyDetails {
  alreadyCredited: boolean
  /** NIP session id of the newest relevant inflow, when one exists. */
  sessionId?: string
  /** Sender name from Nomba's VA transaction list, when exposed. */
  senderName?: string
}

interface UserVaRow {
  id: string
  user_id: string
  account_number: string
  account_name: string | null
  bank_name: string | null
  bank_code: string | null
  provider_account_reference: string | null
  is_active: number
}

/**
 * Finds the user's active Nomba VA row, or null. Exported so the
 * webhook route can reuse the exact same lookup for its
 * account-number-to-user resolution.
 */
export async function findActiveUserVirtualAccount(
  userId: string,
  nativeDB?: any,
): Promise<UserVaRow | null> {
  const result = await d1Query(
    `SELECT id, user_id, account_number, account_name, bank_name, bank_code,
            provider_account_reference, is_active
       FROM user_virtual_accounts
      WHERE user_id = ? AND provider = 'nomba' AND is_active = 1
      LIMIT 1`,
    [userId],
    nativeDB,
  )
  return (result.results?.[0] as UserVaRow) ?? null
}

/** Resolves a receiving VA account number to the owning user id, or null. */
export async function findUserIdByVirtualAccountNumber(
  accountNumber: string,
  nativeDB?: any,
): Promise<string | null> {
  const result = await d1Query(
    "SELECT user_id FROM user_virtual_accounts WHERE account_number = ? AND provider = 'nomba' AND is_active = 1 LIMIT 1",
    [accountNumber],
    nativeDB,
  )
  return (result.results?.[0]?.user_id as string) ?? null
}

// Nomba requires the account holder name to be 8-64 characters. We
// build it deterministically from the user's profile so re-creating a
// lost account later produces the same name instead of a near-duplicate.
function buildAccountName(req: PaymentInitRequest): string {
  const candidates = [
    typeof req.metadata?.fullName === "string" ? req.metadata.fullName.trim() : "",
    req.email?.split("@")[0]?.trim() ?? "",
  ]
  for (const candidate of candidates) {
    if (candidate.length >= 8 && candidate.length <= 64) return candidate
  }
  // Safe fallback that always satisfies Nomba's minLength: 8.
  return "ZamoraxPay Customer"
}

// Nomba requires accountRef to be 16-64 characters and unique per
// account. "ZPVA-" + a 36-char Supabase user UUID = 41 chars, and being
// derived from the user id it is deterministic: a retry after a network
// blip creates the SAME account reference instead of piling up one VA
// per attempt (Nomba's max of 2 live VAs per business in sandbox mode
// makes piling up a real hazard during testing).
function buildAccountRef(userId: string): string {
  const ref = `ZPVA-${userId}`
  return ref.length > 64 ? ref.slice(0, 64) : ref
}

export const nombaAdapter: IPaymentProviderAdapter = {
  key: "nomba",
  label: "Nomba",

  /**
   * VA-model initialize: returns the user's dedicated account details
   * in raw.virtualAccount, with authorizationUrl deliberately
   * undefined. See the file header for how the route and UI branch on
   * this. The amountKobo in the request is NOT sent to Nomba: a static
   * VA accepts transfers of any amount, and the actual credited amount
   * is whatever the customer really transferred (the webhook carries
   * it). amountKobo is still persisted by the fund route as the
   * user's *intended* amount for the pending-funding record and UI.
   */
  async initialize(req: PaymentInitRequest, credentials: PaymentProviderCredentials): Promise<PaymentInitResult> {
    const userId = typeof req.metadata?.userId === "string" ? req.metadata.userId : ""
    if (!userId) {
      // Without a user id there is nobody to own the VA - refuse rather
      // than silently creating an orphan account.
      return { success: false, message: "Nomba funding requires metadata.userId" }
    }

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
      // Happy path: the user already has an active VA - return it
      // immediately, zero Nomba API calls.
      const existing = await findActiveUserVirtualAccount(userId)
      if (existing) {
        return {
          success: true,
          authorizationUrl: undefined, // VA model: no redirect, ever
          providerReference: existing.provider_account_reference ?? undefined,
          message: "Transfer to your dedicated ZamoraxPay account to fund your wallet",
          raw: {
            virtualAccount: {
              accountNumber: existing.account_number,
              accountName: existing.account_name ?? "",
              bankName: existing.bank_name ?? "",
              accountReference: existing.provider_account_reference ?? "",
            } satisfies NombaVirtualAccountDetails,
          },
        }
      }

      // First funding attempt: create the user's dedicated VA.
      const accountRef = buildAccountRef(userId)
      const accountName = buildAccountName(req)

      const res = await fetchWithRetry(
        `${auth.baseUrl}/v1/accounts/virtual`,
        {
          method: "POST",
          headers: auth.headers,
          body: JSON.stringify({
            accountRef,
            accountName,
            // callbackUrl is per-ACCOUNT in Nomba (optional): we rely on
            // the dashboard-configured webhook URL instead, so a VA-level
            // callback can never drift from the dashboard setting.
          }),
        },
        { retries: 2, timeoutMs: 15_000, retryUnsafe: false },
      )
      const json = (await res.json().catch(() => null)) as any

      const accountNumber = json?.data?.bankAccountNumber
      if (!res.ok || !accountNumber) {
        // A concurrent request may have created the VA between our
        // SELECT and this POST (same accountRef, so Nomba itself may
        // also have deduped). Re-check our table before reporting
        // failure so a harmless race doesn't block the user.
        const raced = await findActiveUserVirtualAccount(userId)
        if (raced) {
          return {
            success: true,
            authorizationUrl: undefined,
            providerReference: raced.provider_account_reference ?? undefined,
            message: "Transfer to your dedicated ZamoraxPay account to fund your wallet",
            raw: {
              virtualAccount: {
                accountNumber: raced.account_number,
                accountName: raced.account_name ?? "",
                bankName: raced.bank_name ?? "",
                accountReference: raced.provider_account_reference ?? "",
              } satisfies NombaVirtualAccountDetails,
            },
          }
        }
        return {
          success: false,
          message: json?.description ?? json?.message ?? "Nomba virtual account creation failed",
          raw: json,
        }
      }

      // Persist. INSERT OR IGNORE + re-select handles the (unlikely)
      // double-insert race via UNIQUE(user_id, provider).
      await d1Query(
        `INSERT OR IGNORE INTO user_virtual_accounts
           (id, user_id, provider, account_number, account_name, bank_name, bank_code, provider_account_reference)
         VALUES (?, ?, 'nomba', ?, ?, ?, NULL, ?)`,
        [randomUUID(), userId, String(accountNumber), json?.data?.bankAccountName ?? accountName, json?.data?.bankName ?? "", json?.data?.accountRef ?? accountRef],
      )
      const saved = await findActiveUserVirtualAccount(userId)

      return {
        success: true,
        authorizationUrl: undefined,
        providerReference: json?.data?.accountRef ?? accountRef,
        message: "Transfer to your dedicated ZamoraxPay account to fund your wallet",
        raw: {
          virtualAccount: {
            accountNumber: saved?.account_number ?? String(accountNumber),
            accountName: saved?.account_name ?? json?.data?.bankAccountName ?? accountName,
            bankName: saved?.bank_name ?? json?.data?.bankName ?? "",
            accountReference: saved?.provider_account_reference ?? json?.data?.accountRef ?? accountRef,
          } satisfies NombaVirtualAccountDetails,
        },
      }
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : "Nomba request failed" }
    }
  },

  /**
   * Verify-by-reference for the VA model. Unlike Korapay/Paystack, our
   * funding reference (ZPWF-<uuid>) means nothing to Nomba - a VA
   * transfer carries no merchant reference at all, so verification
   * means: resolve the reference to its pending_wallet_fundings row,
   * find the user's VA, and look for SUCCESS inflows on that VA since
   * the funding attempt was created. The shared
   * walletFundingVerification service credits what this returns using
   * ZPWF-NOMBA-<sessionId> as the wallet reference, which is the exact
   * same reference the webhook path uses for the same transfer (the
   * webhook eventId IS the sessionId) - so verify and webhook can never
   * double-credit each other. creditWallet is additionally idempotent
   * on that reference regardless.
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
      const fundingResult = await d1Query(
        "SELECT user_id, provider, created_at FROM pending_wallet_fundings WHERE reference = ? LIMIT 1",
        [reference],
      )
      const funding = fundingResult.results?.[0]
      if (!funding || funding.provider !== "nomba") {
        return { success: false, status: "failed", message: "Unknown or non-Nomba funding reference" }
      }

      const va = await findActiveUserVirtualAccount(funding.user_id)
      if (!va) {
        return { success: false, status: "failed", message: "No Nomba virtual account exists for this funding" }
      }

      // Nomba's dateFrom is UTC "YYYY-MM-DDTHH:mm:ss". Start the window
      // slightly before the funding attempt to absorb clock skew between
      // our clock and Nomba's.
      const createdMs = Date.parse(String(funding.created_at).replace(" ", "T") + "Z")
      const windowStart = new Date((Number.isNaN(createdMs) ? Date.now() : createdMs) - 5 * 60_000)
        .toISOString()
        .slice(0, 19)

      const res = await fetchWithRetry(
        `${auth.baseUrl}/v1/transactions/virtual?virtual_account=${encodeURIComponent(va.account_number)}&dateFrom=${encodeURIComponent(windowStart)}&limit=50`,
        { method: "GET", headers: auth.headers },
        { retries: 2, timeoutMs: 10_000 },
      )
      const json = (await res.json().catch(() => null)) as any
      if (!res.ok) {
        return {
          success: false,
          status: "pending",
          message: json?.description ?? `Nomba VA transaction fetch failed (HTTP ${res.status})`,
          raw: json,
        }
      }

      const results: any[] = Array.isArray(json?.data?.results) ? json.data.results : []
      // Only real inflows, only final successes. Status values are
      // documented case-insensitive (SUCCESS/Success/success)  - 
      // normalize before comparing, exactly as Nomba's response-codes
      // guide instructs.
      const credits = results
        .filter((t) => String(t?.type ?? "") === "vact_transfer")
        .filter((t) => String(t?.status ?? "").toUpperCase() === "SUCCESS")
        .filter((t) => Number(t?.amount ?? 0) > 0)
        .map((t) => ({
          sessionId: String(t.sessionId ?? t.id ?? ""),
          amountKobo: Math.round(Number(t.amount) * 100),
          senderName: typeof t.senderName === "string" ? t.senderName : undefined,
          timeCreated: String(t.timeCreated ?? ""),
        }))
        .filter((t) => t.sessionId.length > 0)

      if (credits.length === 0) {
        return { success: false, status: "pending", message: "No completed transfer to this account yet", raw: json }
      }

      // Which of these are already credited in wallet_transactions?
      // One indexed SELECT per candidate (a handful at most - VA inflows
      // since the funding attempt was created).
      let newestUncredited: (typeof credits)[number] | null = null
      for (const credit of credits) {
        const walletRef = `ZPWF-NOMBA-${credit.sessionId}`
        const existing = await d1Query(
          "SELECT 1 AS one FROM wallet_transactions WHERE reference = ? LIMIT 1",
          [walletRef],
        )
        if (!existing.results?.length && !newestUncredited) {
          newestUncredited = credit
        }
      }

      const newest = credits[0]
      return {
        success: true,
        status: "success",
        amountKobo: (newestUncredited ?? newest).amountKobo,
        providerReference: (newestUncredited ?? newest).sessionId,
        message: newestUncredited
          ? "Transfer received and ready to credit"
          : "Transfer already credited",
        raw: {
          alreadyCredited: !newestUncredited,
          sessionId: (newestUncredited ?? newest).sessionId,
          senderName: (newestUncredited ?? newest).senderName,
        } satisfies NombaVerifyDetails,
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
   * section still verify.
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
