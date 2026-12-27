// app/api/esim/topup/route.ts
// Top up an eSIM the user already owns. Same non-idempotency contract as
// buy: one provider call, never retried, unknown outcome goes to needs_review.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { topupEsim } from "@/src/services/esimService"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const { parentOrderId, packageId, transactionPin } = await req.json()
    if (!parentOrderId || !packageId || !transactionPin) {
      return NextResponse.json({ error: "parentOrderId, packageId, and transactionPin are required" }, { status: 400 })
    }

    const result = await topupEsim({
      userId: auth.uid,
      parentOrderId: String(parentOrderId),
      packageId: String(packageId),
      transactionPin: String(transactionPin),
    })
    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "eSIM top-up failed" }, { status: 500 })
  }
}
