// app/api/promo-codes/validate/route.ts
// RETENTION FEATURE — checkout promo-code validation. Read-only: the
// actual redemption happens server-side inside purchaseFlow when the
// order is created, so a validated code can still be gone at purchase
// time (that just means no discount, never a broken purchase).
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { validatePromoCode } from "@/src/services/promoCodes"

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  try {
    const body = await req.json()
    const code = typeof body.code === "string" ? body.code : ""
    const serviceType = typeof body.serviceType === "string" ? body.serviceType : ""
    const amountKobo = Number(body.amountKobo)

    if (!code || !serviceType || !Number.isInteger(amountKobo) || amountKobo <= 0) {
      return NextResponse.json({ error: "code, serviceType, and a positive integer amountKobo are required" }, { status: 400 })
    }

    const result = await validatePromoCode({ userId: auth.uid, code, serviceType, amountKobo })
    return NextResponse.json(result)
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not validate this promo code." },
      { status: 500 },
    )
  }
}
