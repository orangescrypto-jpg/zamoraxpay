// app/api/vtu/betting/route.ts
// POST /api/vtu/betting — Fund Betting Wallet purchase.
//
// NOTE: this file previously contained a copy of the platforms/route.ts GET
// handler and had NO POST export, so the page's POST returned an empty 405
// and res.json() threw "Unexpected end of JSON input". The platform list
// lives in ./platforms/route.ts.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { runPurchaseFlow } from "@/src/services/purchaseFlow"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const { platform, accountId, amountKobo, transactionPin, promoCode } = await req.json()
    if (!platform || !accountId || !amountKobo || !transactionPin) {
      return NextResponse.json(
        { error: "platform, accountId, amountKobo, and transactionPin are required" },
        { status: 400 },
      )
    }

    const MIN_BETTING_KOBO = 5000 // ₦50 — matches the betting page's client-side minimum
    if (typeof amountKobo !== "number" || !Number.isInteger(amountKobo) || amountKobo < MIN_BETTING_KOBO) {
      return NextResponse.json({ error: "Minimum betting wallet funding is ₦50" }, { status: 400 })
    }

    const result = await runPurchaseFlow({
      userId: auth.uid,
      serviceType: "betting",
      networkOrBiller: String(platform),
      recipient: String(accountId).trim(),
      requestedAmountKobo: amountKobo,
      transactionPin,
      promoCode: typeof promoCode === "string" ? promoCode.trim().toUpperCase().slice(0, 24) : undefined,
    })

    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Purchase failed" }, { status: 500 })
  }
}
