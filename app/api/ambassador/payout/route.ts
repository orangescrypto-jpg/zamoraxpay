// app/api/ambassador/payout/route.ts
// Ambassador earnings payout request. This is the SAME withdrawal flow
// as /api/wallet/withdraw — requestAmbassadorWithdrawal reuses the PIN
// check, minimum amount, funding-source guardrail and fee — but the
// eligible amount is the ambassador earnings pool instead of the
// funded-wallet balance. The row lands in the existing /admin/withdrawals
// queue, tagged as an ambassador payout; admin approve/reject/mark-paid
// need no new screen.

import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { requestAmbassadorWithdrawal } from "@/src/services/withdrawals"
import { isFeatureEnabled } from "@/src/services/config"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  // Same server-side guardrail posture as POST /api/wallet/withdraw:
  // the flags are re-checked here no matter what the UI shows.
  if (!(await isFeatureEnabled("withdrawal"))) {
    return NextResponse.json({ success: false, message: "Withdrawals are currently unavailable" }, { status: 403 })
  }
  if (!(await isFeatureEnabled("ambassador_program"))) {
    return NextResponse.json({ success: false, message: "The Ambassador Program is currently unavailable" }, { status: 403 })
  }

  try {
    const { amountKobo, bankName, accountNumber, accountName, bankCode, transactionPin } = await req.json()

    if (!amountKobo || !bankName || !accountNumber || !accountName || !transactionPin) {
      return NextResponse.json(
        { success: false, message: "amountKobo, bankName, accountNumber, accountName, and transactionPin are required" },
        { status: 400 },
      )
    }

    const result = await requestAmbassadorWithdrawal({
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
    return NextResponse.json({ success: false, message: err instanceof Error ? err.message : "Payout request failed" }, { status: 500 })
  }
}
