// app/api/wallet/withdraw/route.ts
import { NextRequest, NextResponse } from "next/server"
import { requireAuth, requirePurchaser } from "@/lib/auth-server"
import { requestWithdrawal, getWithdrawableBalance, getWithdrawalLimits } from "@/src/services/withdrawals"
import { isFeatureEnabled } from "@/src/services/config"
import { d1Query } from "@/lib/d1"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const [withdrawableBalance, history, limits] = await Promise.all([
    getWithdrawableBalance(auth.uid),
    d1Query("SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC LIMIT 50", [auth.uid]),
    getWithdrawalLimits("funded"),
  ])

  return NextResponse.json({
    withdrawableBalanceKobo: withdrawableBalance,
    withdrawals: history.results ?? [],
    minAmountKobo: limits.minAmountKobo,
    feeKobo: limits.feeKobo,
  })
}

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  // This is the actual guardrail — /api/withdrawal-status only controls
  // what the UI shows. Without this check, a user could still POST here
  // directly while admin has the feature switched off.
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

    const result = await requestWithdrawal({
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
