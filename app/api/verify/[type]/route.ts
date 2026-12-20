// app/api/verify/[type]/route.ts
// Authenticated proxy for the checkout verification endpoints. The provider
// key NEVER reaches the browser - the pages call this route with the biller
// + identifier and get back a verified name (and address for meters).
//   POST /api/verify/smartcard   { biller, smartcardNumber }
//   POST /api/verify/meter       { biller, meterNumber, meterType }
//   POST /api/verify/betting     { biller, customerId }
// When mySubwallet is not the active provider for that service the response
// is { available: false } - the pages hide the banner and carry on exactly
// as before.
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import {
  verifySmartcardForCheckout,
  verifyMeterForCheckout,
  verifyBettingForCheckout,
} from "@/src/services/verification"

export async function POST(req: NextRequest, { params }: { params: Promise<{ type: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const { type } = await params
  try {
    const body = await req.json()
    if (type === "smartcard") {
      const { biller, smartcardNumber } = body ?? {}
      if (!biller || !smartcardNumber) {
        return NextResponse.json({ error: "biller and smartcardNumber are required" }, { status: 400 })
      }
      return NextResponse.json(await verifySmartcardForCheckout(String(biller), String(smartcardNumber)))
    }
    if (type === "meter") {
      const { biller, meterNumber, meterType } = body ?? {}
      if (!biller || !meterNumber) {
        return NextResponse.json({ error: "biller and meterNumber are required" }, { status: 400 })
      }
      return NextResponse.json(
        await verifyMeterForCheckout(String(biller), String(meterNumber), meterType === "postpaid" ? "postpaid" : "prepaid"),
      )
    }
    if (type === "betting") {
      const { biller, customerId } = body ?? {}
      if (!biller || !customerId) {
        return NextResponse.json({ error: "biller and customerId are required" }, { status: 400 })
      }
      return NextResponse.json(await verifyBettingForCheckout(String(biller), String(customerId)))
    }
    return NextResponse.json({ error: "Unknown verification type" }, { status: 404 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Verification failed" }, { status: 500 })
  }
}
