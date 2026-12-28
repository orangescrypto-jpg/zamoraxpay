// app/api/wallet/withdraw/rewards/route.ts
// Rewards withdrawals - claimed cashback + referral bonus + daily
// check-in rewards, drawn from their own pool through the SAME
// request -> admin review -> approve/reject -> mark-paid flow as every
// other cash-out. GET returns the pool balance plus this user's own
// rewards withdrawal history; POST submits a request (same server-side
// feature-flag guardrail as the funded refund and A2C withdrawal).
import { NextRequest, NextResponse } from "next/server"
import { requireAuth, requirePurchaser } from "@/lib/auth-server"
import { requestRewardsWithdrawal, getRewardsWithdrawableBalance, listWithdrawalsBySource, getWithdrawalLimits } from "@/src/services/withdrawals"
import { isFeatureEnabled } from "@/src/services/config"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const [rewardsBalanceKobo, withdrawals, limits] = await Promise.all([
    getRewardsWithdrawableBalance(auth.uid),
    listWithdrawalsBySource(auth.uid, "rewards_earnings", 10),
    getWithdrawalLimits("rewards_earnings"),
  ])

  return NextResponse.json({
    rewardsBalanceKobo,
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

    const result = await requestRewardsWithdrawal({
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
