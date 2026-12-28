// app/api/airtime-to-cash/flow/route.ts
// The guided API-mode Airtime to Cash flow (mySubwallet). One authenticated
// route, action-switched, because the provider itself runs all three OTP
// steps on ONE endpoint (/api/cash with step 1|2|3):
//   POST { action: "start",   network, phone }             -> request OTP (MTN/Airtel)
//   POST { action: "confirm", transferId, otp }            -> confirm OTP
//   POST { action: "convert", transferId, amount, sharePin } -> finish (callback credits the wallet)
//   POST { action: "glo_start", phone, amount }            -> one-time Glo link
//   POST { action: "glo_check", transferId }               -> Glo progress / dial code
//   POST { action: "status", transferId }                  -> transfer + claim status
// GET ?limit=N -> the user's own transfer history.
// Debit-SMS claims are a multipart upload, so they live in ../claim/route.ts.
import { NextRequest, NextResponse } from "next/server"
import { requireAuth, requirePurchaser } from "@/lib/auth-server"
import {
  requestA2cOtp,
  confirmA2cOtp,
  convertA2c,
  startGloA2c,
  checkGloA2c,
  getA2cStatus,
  listMyA2cTransfers,
} from "@/src/services/airtimeToCashService"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const limit = Math.min(50, Math.max(1, Number(req.nextUrl.searchParams.get("limit") ?? "20")))
  const transfers = await listMyA2cTransfers(auth.uid, limit)
  return NextResponse.json({ transfers })
}

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const body = await req.json()
    const action = String(body?.action ?? "")

    if (action === "start") {
      const { network, phone } = body ?? {}
      if (!network || !phone) return NextResponse.json({ error: "network and phone are required" }, { status: 400 })
      return NextResponse.json(await requestA2cOtp(auth.uid, String(network), String(phone)))
    }

    if (action === "confirm") {
      const { transferId, otp } = body ?? {}
      if (!transferId || !otp) return NextResponse.json({ error: "transferId and otp are required" }, { status: 400 })
      return NextResponse.json(await confirmA2cOtp(auth.uid, String(transferId), String(otp)))
    }

    if (action === "convert") {
      const { transferId, amount, sharePin } = body ?? {}
      if (!transferId || !amount || !sharePin) {
        return NextResponse.json({ error: "transferId, amount, and sharePin are required" }, { status: 400 })
      }
      return NextResponse.json(
        await convertA2c(auth.uid, String(transferId), Number(amount), String(sharePin)),
        { status: 200 },
      )
    }

    if (action === "glo_start") {
      const { phone, amount } = body ?? {}
      if (!phone || !amount) return NextResponse.json({ error: "phone and amount are required" }, { status: 400 })
      return NextResponse.json(await startGloA2c(auth.uid, String(phone), Number(amount)))
    }

    if (action === "glo_check") {
      const { transferId } = body ?? {}
      if (!transferId) return NextResponse.json({ error: "transferId is required" }, { status: 400 })
      return NextResponse.json(await checkGloA2c(auth.uid, String(transferId)))
    }

    if (action === "status") {
      const { transferId } = body ?? {}
      if (!transferId) return NextResponse.json({ error: "transferId is required" }, { status: 400 })
      return NextResponse.json(await getA2cStatus(auth.uid, String(transferId)))
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Airtime to Cash request failed" }, { status: 500 })
  }
}
