// app/api/vtu/airtime/route.ts
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { runPurchaseFlow } from "@/src/services/purchaseFlow"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const { network, phone, amountKobo, transactionPin, confirmNetworkMismatch, promoCode, giftMessage } = await req.json()
    if (!network || !phone || !amountKobo || !transactionPin) {
      return NextResponse.json({ error: "network, phone, amountKobo, and transactionPin are required" }, { status: 400 })
    }

    // ₦100 minimum — raised from ₦50 because Inlomax (one of the
    // fallback providers in the chain) rejects anything below ₦100
    // with "Minimum airtime topup is NGN100". Keeping a single
    // app-wide floor above every enabled provider's own minimum is
    // simpler than per-provider validation before routing, and avoids
    // a debit-then-refund round trip whenever Inlomax is tried.
    const MIN_AIRTIME_KOBO = 10000 // ₦100 minimum
    if (amountKobo < MIN_AIRTIME_KOBO) {
      return NextResponse.json({ error: "Minimum airtime purchase is ₦100" }, { status: 400 })
    }

    const result = await runPurchaseFlow({
      userId: auth.uid,
      serviceType: "airtime",
      networkOrBiller: network,
      recipient: phone,
      requestedAmountKobo: amountKobo,
      transactionPin,
      confirmNetworkMismatch: !!confirmNetworkMismatch,
      // RETENTION FEATURES — promo code + gift message. Both optional;
      // the promo is re-validated server-side inside purchaseFlow and a
      // gift note is only stored when the data_gifting flag is on.
      promoCode: typeof promoCode === "string" ? promoCode.trim().toUpperCase().slice(0, 24) : undefined,
      giftMessage: typeof giftMessage === "string" ? giftMessage.trim().slice(0, 140) || undefined : undefined,
    })

    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Purchase failed" }, { status: 500 })
  }
}
