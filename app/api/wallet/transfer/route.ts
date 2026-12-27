// app/api/wallet/transfer/route.ts
// Wallet-to-wallet transfer by phone number. requireAuth is the
// blocked-number-gated variant (requirePurchaser) - a blocked number can
// never send, and the service re-checks both sides of the transfer. All
// money rules live in src/services/walletTransfer.ts (funded-pool only,
// PIN via checkPinWithLimit, flat limits, idempotent references).
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { transferToUser } from "@/src/services/walletTransfer"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req) // blocked-number-gated variant
  if (!auth.ok) return auth.error
  try {
    const { recipientPhone, amountKobo, transactionPin, note } = await req.json()
    if (!recipientPhone || !amountKobo || !transactionPin) {
      return NextResponse.json({ error: "recipientPhone, amountKobo and transactionPin are required" }, { status: 400 })
    }
    const result = await transferToUser({
      senderUserId: auth.uid,
      recipientPhone: String(recipientPhone),
      amountKobo: Math.round(Number(amountKobo)),
      transactionPin: String(transactionPin),
      note: note ? String(note).slice(0, 140) : undefined,
    })
    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Transfer failed" }, { status: 500 })
  }
}
