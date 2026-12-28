// app/api/vtu/data/route.ts
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { runPurchaseFlow } from "@/src/services/purchaseFlow"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const { network, phone, planCode, transactionPin, expectedPriceKobo, confirmNetworkMismatch, promoCode, giftMessage } = await req.json()
    if (!network || !phone || !planCode || !transactionPin) {
      return NextResponse.json({ error: "network, phone, planCode, and transactionPin are required" }, { status: 400 })
    }

    const result = await runPurchaseFlow({
      userId: auth.uid,
      serviceType: "data",
      networkOrBiller: network,
      recipient: phone,
      planCode,
      transactionPin,
      expectedPriceKobo: typeof expectedPriceKobo === "number" ? expectedPriceKobo : undefined,
      confirmNetworkMismatch: !!confirmNetworkMismatch,
      // RETENTION FEATURES — promo code + gift message (validated /
      // stored server-side inside purchaseFlow; never trusted from the
      // checkout preview).
      promoCode: typeof promoCode === "string" ? promoCode.trim().toUpperCase().slice(0, 24) : undefined,
      giftMessage: typeof giftMessage === "string" ? giftMessage.trim().slice(0, 140) || undefined : undefined,
    })

    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Purchase failed" }, { status: 500 })
  }
}
