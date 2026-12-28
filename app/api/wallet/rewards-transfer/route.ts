// app/api/wallet/rewards-transfer/route.ts
// Moves some or all of the user's Rewards balance (claimed cashback +
// referral bonus + daily-streak rewards) into their main spendable
// wallet instantly - an internal transfer between the user's own
// buckets, NOT a cash-out, so there is no admin review step. On the
// ledger it is a debit of the Rewards pool (ZPRWXFER-<id>) plus a real
// 'funding' credit (ZPRWXFERIN-<id>), so the transferred money follows
// normal funded-deposit withdrawal rules from then on. See
// transferRewardsToWallet in src/services/withdrawals.ts.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { transferRewardsToWallet } from "@/src/services/withdrawals"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const { amountKobo, transactionPin } = await req.json()

    if (!amountKobo || !transactionPin) {
      return NextResponse.json({ error: "amountKobo and transactionPin are required" }, { status: 400 })
    }

    const result = await transferRewardsToWallet(auth.uid, Math.round(Number(amountKobo)), String(transactionPin))

    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Transfer failed" }, { status: 500 })
  }
}
