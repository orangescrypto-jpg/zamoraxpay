// app/api/admin/promo-codes/route.ts
// RETENTION FEATURE — admin CRUD for checkout promo codes.
// GET lists every code with usage; POST creates one. Both require the
// `admin` role (same tier as pricing/feature flags), enforced by
// requireAdmin.
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { createPromoCode, listPromoCodes } from "@/src/services/promoCodes"

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  const codes = await listPromoCodes()
  return NextResponse.json({ codes })
}

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const body = await req.json()
    const result = await createPromoCode(
      {
        code: body.code,
        description: body.description ?? null,
        discountType: body.discountType === "flat" ? "flat" : "percentage",
        discountValue: body.discountValue,
        maxDiscountKobo: body.maxDiscountKobo,
        minPurchaseKobo: body.minPurchaseKobo,
        serviceType: body.serviceType ?? null,
        startsAt: body.startsAt ?? null,
        expiresAt: body.expiresAt ?? null,
        maxRedemptions: body.maxRedemptions,
        maxRedemptionsPerUser: body.maxRedemptionsPerUser,
      },
      auth.uid,
    )
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: 400 })
    return NextResponse.json({ success: true, id: result.id, message: result.message })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not create the promo code." },
      { status: 500 },
    )
  }
}
