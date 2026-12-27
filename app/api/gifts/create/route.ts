// app/api/gifts/create/route.ts
// Creates a gift code: PIN-checked, wallet debited up front (see
// src/services/gifts.ts for the money rules), code returned only after the
// debit succeeds. requirePurchaser means a logged-in, non-blocked account.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"
import { createGift, type GiftType } from "@/src/services/gifts"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const body = await req.json()
    const type = String(body?.type ?? "") as GiftType
    const transactionPin = String(body?.transactionPin ?? "")
    if (!type || !transactionPin) {
      return NextResponse.json({ error: "type and transactionPin are required" }, { status: 400 })
    }

    // The tier drives the daily creation limit - resolve it from the DB,
    // never from the request body.
    const tierRow = (await d1Query("SELECT tier FROM users WHERE id = ?", [auth.uid])).results?.[0]
    const tier = (tierRow?.tier as string) === "reseller" ? "reseller" : "retail"

    const result = await createGift(
      {
        creatorUserId: auth.uid,
        creatorTier: tier,
        type,
        transactionPin,
        idempotencyKey: body?.idempotencyKey ? String(body.idempotencyKey).slice(0, 60) : undefined,
        amountKobo: body?.amountKobo !== undefined && body?.amountKobo !== null ? Math.round(Number(body.amountKobo)) : undefined,
        networkOrBiller: body?.networkOrBiller ? String(body.networkOrBiller) : null,
        planCode: body?.planCode ? String(body.planCode) : null,
        planLabel: body?.planLabel ? String(body.planLabel).slice(0, 120) : null,
        quantity: body?.quantity !== undefined ? Number(body.quantity) : undefined,
        recipientPhone: body?.recipientPhone ? String(body.recipientPhone).slice(0, 20) : null,
        sharedMessage: body?.sharedMessage ? String(body.sharedMessage) : null,
        recipients: body?.recipients !== undefined ? Math.floor(Number(body.recipients)) : undefined,
        expectedPriceKobo: body?.expectedPriceKobo !== undefined ? Math.round(Number(body.expectedPriceKobo)) : undefined,
        ip: ipOf(req),
        deviceHash: req.headers.get("x-zp-device"),
      },
    )

    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not create the gift" }, { status: 500 })
  }
}

function ipOf(req: NextRequest): string | null {
  const fwd = req.headers.get("x-forwarded-for")
  return fwd ? fwd.split(",")[0]?.trim() || null : null
}
