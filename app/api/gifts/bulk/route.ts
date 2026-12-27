// app/api/gifts/bulk/route.ts
// Bulk giveaway batches: ONE debit for the whole batch
// (ZPGIFTBATCH-<batchId>), codes inserted only after the debit succeeds.
// POST creates a batch; GET lists the creator's batches with per-status
// code counts.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"
import { createGiftBatch, listMyBatches, type GiftType } from "@/src/services/gifts"

export async function GET(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error
  try {
    const batches = await listMyBatches(auth.uid)
    return NextResponse.json({ batches })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load batches" }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error
  try {
    const body = await req.json()
    const type = String(body?.type ?? "") as GiftType
    const transactionPin = String(body?.transactionPin ?? "")
    const quantity = Number(body?.quantity)
    if (!type || !transactionPin || !Number.isFinite(quantity)) {
      return NextResponse.json({ error: "type, transactionPin and quantity are required" }, { status: 400 })
    }

    const tierRow = (await d1Query("SELECT tier FROM users WHERE id = ?", [auth.uid])).results?.[0]
    const tier = (tierRow?.tier as string) === "reseller" ? "reseller" : "retail"

    const result = await createGiftBatch({
      creatorUserId: auth.uid,
      creatorTier: tier,
      type,
      transactionPin,
      quantity,
      label: body?.label ? String(body.label) : null,
      sharedMessage: body?.sharedMessage ? String(body.sharedMessage) : null,
      amountKobo: body?.amountKobo !== undefined && body?.amountKobo !== null ? Math.round(Number(body.amountKobo)) : undefined,
      networkOrBiller: body?.networkOrBiller ? String(body.networkOrBiller) : null,
      planCode: body?.planCode ? String(body.planCode) : null,
      planLabel: body?.planLabel ? String(body.planLabel).slice(0, 120) : null,
      expectedUnitPriceKobo: body?.expectedUnitPriceKobo !== undefined ? Math.round(Number(body.expectedUnitPriceKobo)) : undefined,
      ip: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null,
      deviceHash: req.headers.get("x-zp-device"),
    })
    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not create the batch" }, { status: 500 })
  }
}
