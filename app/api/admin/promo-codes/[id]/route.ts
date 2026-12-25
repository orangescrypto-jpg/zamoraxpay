// app/api/admin/promo-codes/[id]/route.ts
// RETENTION FEATURE — toggle or delete a single admin promo code.
import { NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth-server"
import { deletePromoCode, setPromoCodeEnabled } from "@/src/services/promoCodes"

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  const { id } = await params
  try {
    const body = await req.json()
    if (typeof body.isEnabled !== "boolean") {
      return NextResponse.json({ error: "isEnabled (boolean) is required" }, { status: 400 })
    }
    await setPromoCodeEnabled(id, body.isEnabled)
    return NextResponse.json({ success: true })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not update the promo code." },
      { status: 500 },
    )
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  const { id } = await params
  await deletePromoCode(id)
  return NextResponse.json({ success: true })
}
