// app/api/wallet/a2c-transfer/route.ts
// Moves some or all of the user's Airtime-to-Cash balance into their
// main spendable wallet instantly - an internal transfer between the
// user's own buckets, NOT a cash-out, so there is no admin review step.
// On the ledger it is a debit of the A2C pool (ZPA2CXFER-<id>) plus a
// real 'funding' credit (ZPA2CXFERIN-<id>), so the transferred money
// follows normal funded-deposit withdrawal rules from then on. See
// transferA2cToWallet in src/services/withdrawals.ts.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { transferA2cToWallet } from "@/src/services/withdrawals"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const { amountKobo, transactionPin } = await req.json()

    if (!amountKobo || !transactionPin) {
      return NextResponse.json({ error: "amountKobo and transactionPin are required" }, { status: 400 })
    }

    const result = await transferA2cToWallet(auth.uid, Math.round(Number(amountKobo)), String(transactionPin))

    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Transfer failed" }, { status: 500 })
  }
}
