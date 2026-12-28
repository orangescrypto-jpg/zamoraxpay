// app/api/wallet/withdraw/a2c/route.ts
// Airtime-to-Cash withdrawals - the SAME request -> admin review ->
// approve/reject -> mark-paid flow as the funded-wallet refund, drawn
// from the A2C pool instead of deposits. GET returns the pool balance
// plus this user's own A2C withdrawal history; POST submits a request
// (same feature flag as every other cash-out: the server-side flag
// check is the guardrail, the /api/withdrawal-status read only controls
// what the UI shows).
import { NextRequest, NextResponse } from "next/server"
import { requireAuth, requirePurchaser } from "@/lib/auth-server"
import { requestA2cWithdrawal, getA2cWithdrawableBalance, listWithdrawalsBySource, getWithdrawalLimits } from "@/src/services/withdrawals"
import { isFeatureEnabled } from "@/src/services/config"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const [a2cBalanceKobo, withdrawals, limits] = await Promise.all([
    getA2cWithdrawableBalance(auth.uid),
    listWithdrawalsBySource(auth.uid, "a2c_earnings", 10),
    getWithdrawalLimits("a2c_earnings"),
  ])

  return NextResponse.json({
    a2cBalanceKobo,
    withdrawals,
    minAmountKobo: limits.minAmountKobo,
    feeKobo: limits.feeKobo,
  })
}

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  if (!(await isFeatureEnabled("withdrawal"))) {
    return NextResponse.json({ error: "Withdrawals are currently unavailable" }, { status: 403 })
  }

  try {
    const { amountKobo, bankName, accountNumber, accountName, bankCode, transactionPin } = await req.json()

    if (!amountKobo || !bankName || !accountNumber || !accountName || !transactionPin) {
      return NextResponse.json(
        { error: "amountKobo, bankName, accountNumber, accountName, and transactionPin are required" },
        { status: 400 },
      )
    }

    // Validate the kobo amount here so a malformed body gets a clean
    // 400 instead of surfacing as a 500 from debitWallet's integer check.
    if (!Number.isInteger(amountKobo) || amountKobo <= 0) {
      return NextResponse.json({ error: "amountKobo must be a positive whole number of kobo" }, { status: 400 })
    }

    const result = await requestA2cWithdrawal({
      userId: auth.uid,
      amountKobo,
      bankName,
      accountNumber,
      accountName,
      bankCode,
      transactionPin,
    })

    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Withdrawal request failed" }, { status: 500 })
  }
}
