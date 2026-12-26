// src/services/providers/vtu/clubkonnect.ts
// src/services/providers/vtu/clubkonnect.ts
// ClubKonnect (Nellobyte Systems) adapter — implements IVtuProviderAdapter.
//
// Verified against live docs: https://www.clubkonnect.com/APIDocs.asp
// Base: https://www.nellobytesystems.com
// Auth: UserID + APIKey as plain GET query params on every request —
// no bearer token, no signing. Store as credentials.userId /
// credentials.apiKey.
//
// Unlike VTUGate/VTU.ng, ClubKonnect has NO single universal endpoint —
// each service has its own .asp path and its own parameter names:
//   Airtime:      GET /APIAirtimeV1.asp      MobileNetwork, Amount, MobileNumber
//   Data:         GET /APIDatabundleV1.asp   MobileNetwork, DataPlan, MobileNumber
//   Cable TV:     GET /APICableTVV1.asp      CableTV, Package, SmartCardNo, PhoneNo
//                 (preceded by GET /APIVerifyCableTVV1.asp — see note below)
//   Electricity:  GET /APIElectricityV1.asp  ElectricCompany, MeterType, MeterNo, Amount, PhoneNo
//                 (preceded by GET /APIVerifyElectricityV1.asp — see note below)
//   Betting:      GET /APIBettingV1.asp      BettingCompany, CustomerID, Amount
//   Airtime ePIN: GET /APIEPINV1.asp         MobileNetwork, Value, Quantity
//   Data ePIN:    GET /APIDatabundleEPINV1.asp  MobileNetwork, DataPlan, Quantity
// Shared across all services:
//   Query: GET /APIQueryV1.asp?OrderID=.. or ?RequestID=..
//   Cancel: GET /APICancelV1.asp?OrderID=..
//
// Mobile network codes are fixed: 01=MTN, 02=Glo, 03=9mobile/Etisalat, 04=Airtel.
//
// Live no-auth pricing/plan-list endpoints (see syncClubkonnectPlans in
// providerPlanSync.ts) — these need only ?UserID=, not the APIKey:
//   /APIDatabundleNetworkV2.asp   /APIDatabundlePlansV2.asp
//   /APIAirtimeNetworkV2.asp      /APICableTVTypeV2.asp
//   /APICableTVPackagesV2.asp     /APIBettingTypeV2.asp
//   /APIWAECPackagesV2.asp        /APIJAMBPackagesV2.asp
//   /APISmilePackagesV2.asp       /APIEPINDiscountV2.asp
//
// Response shape is consistent across services: { orderid, statuscode,
// status } on submit, with "ORDER_RECEIVED" as the only success value
// at submission time (actual success/failure is async — reconcile via
// APIQueryV1 or the CallBackURL). Electricity purchases can return
// meter token synchronously in the same response.
//
// Cable/electricity: ClubKonnect's docs explicitly recommend calling
// their Verify endpoint (APIVerifyCableTVV1 / APIVerifyElectricityV1)
// before Buy, to confirm the smartcard/meter belongs to the intended
// customer — this adapter does that automatically inside purchase(),
// same as vtugate.ts's own verify-then-buy step, so the router/checkout
// flow never needs to know about this two-call requirement.
//
// exam_pin here covers both WAEC and JAMB — ClubKonnect exposes them
// as two separate .asp endpoints (APIWAECV1 / APIJAMBV1) rather than
// one endpoint with an ExamType switch across providers, so
// req.networkOrBiller selects which underlying endpoint to hit
// ("WAEC" vs "JAMB"), and req.planCode carries their ExamType value
// (e.g. "waecdirect", "de", "utme-mock").

import { fetchWithRetry } from "@/lib/fetch-with-retry"
import { readJsonOrThrow } from "@/src/services/providers/vtu/safeJson"
import { isPreSendNetworkError, resolveSentOutcomeByRequery } from "@/src/services/providers/vtu/ambiguousSend"
import type {
  IVtuProviderAdapter,
  VtuPurchaseRequest,
  VtuPurchaseResult,
  VtuStatusResult,
  VtuProviderCredentials,
  VtuDeliveredData,
} from "@/src/services/providers/vtu/types"

const NETWORK_CODE: Record<string, string> = {
  mtn: "01",
  glo: "02",
  "9mobile": "03",
  etisalat: "03",
  airtel: "04",
}

function networkCode(networkOrBiller: string): string | undefined {
  return NETWORK_CODE[networkOrBiller.toLowerCase()]
}

function buildUrl(baseUrl: string, path: string, params: Record<string, string | number | undefined>): string {
  const url = new URL(`${baseUrl}${path}`)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, String(value))
  }
  return url.toString()
}

async function getJson(url: string): Promise<any> {
  const res = await fetchWithRetry(url, { method: "GET" }, { retries: 2, timeoutMs: 15_000, retryUnsafe: false })
  return readJsonOrThrow(res, "ClubKonnect")
}

function isReceived(json: any): boolean {
  return json?.status === "ORDER_RECEIVED" || json?.statuscode === "100" || json?.statuscode === 100
}

// Betting biller display name ("Bet9ja", "SportyBet", ...) -> ClubKonnect's
// BettingCompany code (e.g. "BET9JA", "prd-sporty-bet"), synced from the
// no-auth GET /APIBettingTypeV2.asp catalog into
// credentials.clubkonnectBettingCodes (see syncClubkonnectBetting in
// providerPlanSync.ts). Same normalization contract as mysubwallet.ts's
// resolveBettingId: lowercase letters+digits only, so "Sporty Bet" (their
// catalog's own name) and "SportyBet" (the UI label) land on the same key.
// Exported for vtuRouter.ts's betting platform-aware candidate skip.
export function resolveClubkonnectBettingCode(
  req: VtuPurchaseRequest,
  credentials: VtuProviderCredentials,
): string | null {
  const raw = credentials.clubkonnectBettingCodes
  if (!raw) return null
  try {
    const map = JSON.parse(raw) as Record<string, string | number>
    const key = String(req.networkOrBiller ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "")
    // Try the exact lowercase-compressed key first, then any stored key whose
    // compressed form matches (sync stores keys under their display names).
    if (map[key] != null) return String(map[key])
    for (const [storedName, code] of Object.entries(map)) {
      if (storedName.toLowerCase().replace(/[^a-z0-9]/g, "") === key) return String(code)
    }
    return null
  } catch {
    return null
  }
}

function extractElectricityData(json: any): VtuDeliveredData | undefined {
  const token = json?.metertoken
  return token ? { token: String(token) } : undefined
}

// Shared status query for checkStatus and purchase()'s ambiguous paths.
// ClubKonnect's APIQueryV1.asp accepts either OrderID (their orderid from
// the submit response) or RequestID (the merchant reference we sent -
// every buy endpoint above carries RequestID = our internal reference).
async function queryStatusImpl(
  credentials: VtuProviderCredentials,
  params: { OrderID?: string; RequestID?: string },
): Promise<VtuStatusResult> {
  const baseUrl = credentials.baseUrl || process.env.CLUBKONNECT_BASE_URL || "https://www.nellobytesystems.com"
  const userId = credentials.userId || process.env.CLUBKONNECT_USERID
  const apiKey = credentials.apiKey || process.env.CLUBKONNECT_APIKEY
  if (!userId || !apiKey) {
    // Not configured means never answerable, not "the order failed" -
    // "failed" here would make the reconcile cron refund an unverified
    // order, so it stays pending for an admin to resolve.
    return { status: "pending", message: "ClubKonnect UserID/APIKey not configured; requery blocked" }
  }

  try {
    const url = buildUrl(baseUrl, "/APIQueryV1.asp", { UserID: userId, APIKey: apiKey, ...params })
    let json: any
    try {
      json = await getJson(url)
    } catch {
      // Non-JSON answer: UNKNOWN, not failed - keep the order parked and
      // let the cron retry, so we never refund an order that may actually
      // have been delivered.
      return { status: "pending", message: "ClubKonnect requery could not be read; will retry", raw: undefined }
    }
    const raw = json?.status
    const rawText = raw == null ? "" : String(raw).toUpperCase()
    const status =
      rawText === "ORDER_COMPLETED" || json?.statuscode === "200" || json?.statuscode === 200
        ? "success"
        : rawText === "ORDER_CANCELLED" || rawText === "ORDER_ERROR"
          ? "failed"
          : "pending" // ORDER_RECEIVED / unknown / absent status: inconclusive, not failed

    let deliveredData: VtuDeliveredData | undefined = extractElectricityData(json)
    if (Array.isArray(json?.TXN_EPIN)) {
      deliveredData = { pins: json.TXN_EPIN.map((e: any) => ({ pin: e.pin, serialNumber: e.sno })) }
    } else if (Array.isArray(json?.TXN_EPIN_DATABUNDLE)) {
      deliveredData = { pins: json.TXN_EPIN_DATABUNDLE.map((e: any) => ({ pin: e.pin, serialNumber: e.sno })) }
    } else if (json?.carddetails) {
      deliveredData = { pins: [{ pin: String(json.carddetails) }] }
    }

    return { status, message: json?.remark ?? json?.status ?? "", deliveredData, raw: json }
  } catch (err) {
    // Timeout / connection error while requerying: UNKNOWN, not failed.
    // Never interpret "could not ask" as "failed".
    return {
      status: "pending",
      message: err instanceof Error ? `ClubKonnect requery unreachable: ${err.message}` : "ClubKonnect requery unreachable; will retry",
    }
  }
}

export const clubkonnectAdapter: IVtuProviderAdapter = {
  key: "clubkonnect",
  label: "ClubKonnect",
  supportsServices: ["airtime", "data", "cable", "electricity", "betting", "exam_pin", "epin"],

  async purchase(req: VtuPurchaseRequest, credentials: VtuProviderCredentials): Promise<VtuPurchaseResult> {
    const baseUrl = credentials.baseUrl || process.env.CLUBKONNECT_BASE_URL || "https://www.nellobytesystems.com"
    const userId = credentials.userId || process.env.CLUBKONNECT_USERID
    const apiKey = credentials.apiKey || process.env.CLUBKONNECT_APIKEY
    if (!userId || !apiKey) return { success: false, message: "ClubKonnect UserID/APIKey not configured" }

    const requestId = req.internalReference.slice(0, 50)
    const auth = { UserID: userId, APIKey: apiKey }

    try {
      let url: string
      switch (req.serviceType) {
        case "airtime": {
          const network = networkCode(req.networkOrBiller)
          if (!network) return { success: false, message: `ClubKonnect: unknown network "${req.networkOrBiller}"` }
          url = buildUrl(baseUrl, "/APIAirtimeV1.asp", {
            ...auth,
            MobileNetwork: network,
            Amount: req.amountKobo / 100,
            MobileNumber: req.recipient,
            RequestID: requestId,
          })
          break
        }
        case "data": {
          const network = networkCode(req.networkOrBiller)
          if (!network) return { success: false, message: `ClubKonnect: unknown network "${req.networkOrBiller}"` }
          url = buildUrl(baseUrl, "/APIDatabundleV1.asp", {
            ...auth,
            MobileNetwork: network,
            DataPlan: req.planCode,
            MobileNumber: req.recipient,
            RequestID: requestId,
          })
          break
        }
        case "cable": {
          // ClubKonnect docs: "Tip: Use Verify Smartcard endpoint
          // before subscription to validate customer." A wrong
          // smartcard/IUC number would otherwise deliver — and charge
          // for — a subscription to the wrong account.
          const verifyUrl = buildUrl(baseUrl, "/APIVerifyCableTVV1.asp", {
            ...auth,
            CableTV: req.networkOrBiller.toLowerCase(),
            SmartCardNo: req.recipient,
          })
          const verifyJson = await getJson(verifyUrl)
          const customerName = verifyJson?.customer_name
          if (!customerName || String(customerName).toUpperCase().includes("INVALID")) {
            return {
              success: false,
              message: customerName ? String(customerName) : "ClubKonnect could not verify this smartcard/IUC number",
              raw: verifyJson,
            }
          }
          url = buildUrl(baseUrl, "/APICableTVV1.asp", {
            ...auth,
            CableTV: req.networkOrBiller.toLowerCase(),
            Package: req.planCode,
            SmartCardNo: req.recipient,
            PhoneNo: req.contactPhone || req.recipient,
            RequestID: requestId,
          })
          break
        }
        case "electricity": {
          // Same rationale as cable: verify the meter belongs to the
          // expected customer before debiting the wallet, per
          // ClubKonnect's docs ("Always call this before Buy
          // Electricity so you can confirm the meter belongs to the
          // intended customer" — the same guidance VTUGate's own docs
          // give, mirrored here for consistency).
          const meterTypeCode = req.meterType === "postpaid" ? "02" : "01"
          const verifyUrl = buildUrl(baseUrl, "/APIVerifyElectricityV1.asp", {
            ...auth,
            ElectricCompany: req.networkOrBiller,
            MeterNo: req.recipient,
            MeterType: meterTypeCode,
          })
          const verifyJson = await getJson(verifyUrl)
          const customerName = verifyJson?.customer_name
          if (!customerName || String(customerName).toUpperCase().includes("INVALID")) {
            return {
              success: false,
              message: customerName ? String(customerName) : "ClubKonnect could not verify this meter number",
              raw: verifyJson,
            }
          }
          url = buildUrl(baseUrl, "/APIElectricityV1.asp", {
            ...auth,
            ElectricCompany: req.networkOrBiller,
            MeterType: meterTypeCode,
            MeterNo: req.recipient,
            Amount: req.amountKobo / 100,
            PhoneNo: req.contactPhone || req.recipient,
            RequestID: requestId,
          })
          break
        }
        case "betting": {
          // BettingCompany must be one of ClubKonnect's own catalog codes
          // ("BET9JA", "prd-sporty-bet", ...) from APIBettingTypeV2.asp —
          // the raw display name the checkout page sent would be rejected.
          // An unmapped platform fails HERE with a clear message instead of
          // a raw provider error, so the router falls through cleanly.
          const bettingCompany = resolveClubkonnectBettingCode(req, credentials)
          if (bettingCompany == null) {
            return {
              success: false,
              message: `ClubKonnect does not offer ${req.networkOrBiller} (or betting billers not synced).`,
            }
          }
          url = buildUrl(baseUrl, "/APIBettingV1.asp", {
            ...auth,
            BettingCompany: bettingCompany,
            CustomerID: req.recipient,
            Amount: req.amountKobo / 100,
            RequestID: requestId,
          })
          break
        }
        case "exam_pin": {
          const endpoint = req.networkOrBiller.toUpperCase() === "JAMB" ? "/APIJAMBV1.asp" : "/APIWAECV1.asp"
          url = buildUrl(baseUrl, endpoint, {
            ...auth,
            ExamType: req.planCode,
            PhoneNo: req.recipient,
            RequestID: requestId,
          })
          break
        }
        case "epin": {
          const network = networkCode(req.networkOrBiller)
          if (!network) return { success: false, message: `ClubKonnect: unknown network "${req.networkOrBiller}"` }
          url = buildUrl(baseUrl, "/APIEPINV1.asp", {
            ...auth,
            MobileNetwork: network,
            Value: req.planCode,
            Quantity: req.quantity && req.quantity > 0 ? req.quantity : 1,
            RequestID: requestId,
          })
          break
        }
        default:
          return { success: false, message: `ClubKonnect does not support service type: ${req.serviceType}` }
      }

      // Only the BUY call is money-moving; the Verify calls above
      // (cable/electricity) create no order, so their failures keep the
      // plain "fall back to the next provider" behavior via the outer
      // catch. The buy call itself gets the sent-ambiguity guard: a
      // timeout/reset or unreadable body after the request went out
      // requeries by the RequestID we sent instead of reporting a clean
      // failure (the double-delivery bug).
      let json: any
      try {
        let res: Response
        try {
          res = await fetchWithRetry(url, { method: "GET" }, { retries: 2, timeoutMs: 15_000, retryUnsafe: false })
        } catch (err) {
          if (!isPreSendNetworkError(err)) {
            return await resolveSentOutcomeByRequery(
              "ClubKonnect",
              () => queryStatusImpl(credentials, { RequestID: requestId }),
              requestId,
            )
          }
          throw err // DNS / refused / TLS handshake: nothing was sent, safe to fail over
        }
        try {
          json = await readJsonOrThrow(res, "ClubKonnect")
        } catch {
          // Response unreadable: the order may exist. Requery by RequestID.
          return await resolveSentOutcomeByRequery(
            "ClubKonnect",
            () => queryStatusImpl(credentials, { RequestID: requestId }),
            requestId,
          )
        }
      } catch (err) {
        // Provably pre-send buy-call failure (DNS, refused, TLS): the
        // provider never received it, safe for the router to fall back.
        return { success: false, message: err instanceof Error ? err.message : "ClubKonnect request failed" }
      }

      // Parseable response. Explicit rejections are safe to fall back;
      // an unrecognized statuscode may still complete, so requery by the
      // RequestID we sent rather than reporting a clean failure.
      const explicitFailure =
        String(json?.status ?? "").toUpperCase() === "ORDER_CANCELLED" ||
        String(json?.status ?? "").toUpperCase() === "ORDER_ERROR" ||
        /(cancel|error|fail|not\s+eligible|ineligible|invalid|insufficient|incorrect|not\s+available)/i.test(
          `${json?.status ?? ""} ${json?.remark ?? ""}`,
        )
      if (!isReceived(json) && json?.statuscode !== "200" && json?.status !== "ORDER_COMPLETED") {
        if (!explicitFailure) {
          return await resolveSentOutcomeByRequery(
            "ClubKonnect",
            () => queryStatusImpl(credentials, { RequestID: requestId }),
            requestId,
          )
        }
        return { success: false, message: json?.status ?? json?.remark ?? "ClubKonnect returned a failing status", raw: json }
      }

      let deliveredData: VtuDeliveredData | undefined
      if (req.serviceType === "electricity") deliveredData = extractElectricityData(json)
      if (req.serviceType === "exam_pin" && json?.carddetails) {
        deliveredData = { pins: [{ pin: String(json.carddetails), serialNumber: undefined }] }
      }
      if (req.serviceType === "epin" && Array.isArray(json?.TXN_EPIN)) {
        deliveredData = {
          pins: json.TXN_EPIN.map((e: any) => ({ pin: e.pin, serialNumber: e.sno })),
        }
      }

      // ORDER_RECEIVED / statuscode "100" means ClubKonnect accepted
      // the order, not that it delivered — only ORDER_COMPLETED /
      // statuscode "200" is a confirmed final delivery.
      const isCompleted = json?.statuscode === "200" || json?.status === "ORDER_COMPLETED"
      return {
        success: true,
        isPending: !isCompleted,
        providerReference: json?.orderid ? String(json.orderid) : requestId,
        message: json?.remark ?? json?.status ?? "Order received by ClubKonnect",
        deliveredData,
        raw: json,
      }
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : "ClubKonnect request failed" }
    }
  },

  async checkStatus(providerReference: string, credentials: VtuProviderCredentials): Promise<VtuStatusResult> {
    const first = await queryStatusImpl(credentials, { OrderID: providerReference })
    if (first.status !== "pending") return first
    // An inconclusive OrderID lookup with OUR merchant reference stored as
    // provider_reference (no orderid was ever captured - the submit
    // response was lost) gets one retry under the RequestID param. Only
    // spent when the first query was inconclusive, so this can never turn
    // a definitive answer into a different one.
    if (/^ZPORD-/i.test(providerReference)) {
      return queryStatusImpl(credentials, { RequestID: providerReference })
    }
    return first
  },
}

// ── Checkout verification ──────────────────────────────────────────────
// Used by src/services/verification.ts. Returns the customer name, or
// throws when ClubKonnect cannot confirm the identifier.

async function verifyCustomer(
  path: string,
  params: Record<string, string>,
  credentials: VtuProviderCredentials,
): Promise<{ name: string }> {
  const baseUrl = credentials.baseUrl || process.env.CLUBKONNECT_BASE_URL || "https://www.nellobytesystems.com"
  const userId = credentials.userId || process.env.CLUBKONNECT_USERID
  const apiKey = credentials.apiKey || process.env.CLUBKONNECT_APIKEY
  if (!userId || !apiKey) throw new Error("ClubKonnect UserID/APIKey not configured")

  const json = await getJson(buildUrl(baseUrl, path, { UserID: userId, APIKey: apiKey, ...params }))
  const name = String(json?.customer_name ?? "").trim()
  // Failures arrive in the same field, e.g. "Error, Invalid Customer ID".
  if (!name || /^error|invalid/i.test(name)) throw new Error(name || "ClubKonnect could not verify this account")
  return { name }
}

export async function verifyClubkonnectBetting(biller: string, customerId: string, credentials: VtuProviderCredentials) {
  const code = resolveClubkonnectBettingCode(
    { serviceType: "betting", networkOrBiller: biller } as VtuPurchaseRequest,
    credentials,
  )
  if (code == null) throw new Error(`ClubKonnect does not offer ${biller}`)
  return verifyCustomer("/APIVerifyBettingV1.asp", { BettingCompany: code, CustomerID: customerId.trim() }, credentials)
}

export async function verifyClubkonnectSmartcard(biller: string, iuc: string, credentials: VtuProviderCredentials) {
  return verifyCustomer("/APIVerifyCableTVV1.asp", { CableTV: biller.toLowerCase(), SmartCardNo: iuc.trim() }, credentials)
}

export async function verifyClubkonnectMeter(
  disco: string,
  meterNumber: string,
  meterType: "prepaid" | "postpaid",
  credentials: VtuProviderCredentials,
) {
  return verifyCustomer(
    "/APIVerifyElectricityV1.asp",
    { ElectricCompany: disco, MeterNo: meterNumber.trim(), MeterType: meterType === "postpaid" ? "02" : "01" },
    credentials,
  )
}
