// app/api/bulk-sms/route.ts
import { NextRequest, NextResponse } from "next/server"
import { requireAuth, requirePurchaser } from "@/lib/auth-server"
import { sendBulkSms, listBulkSmsOrders, parseSmsRecipients, estimateUnits, segmentMessage } from "@/src/services/bulkSmsService"
import { getContactBatch } from "@/src/services/contactBatches"
import { getSettingNumber } from "@/src/services/siteSettings"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const [pricePerUnitKobo, maxRecipients] = await Promise.all([
    getSettingNumber("bulk_sms_price_per_unit_kobo", 400),
    getSettingNumber("bulk_sms_max_recipients", 500),
  ])
  const orders = await listBulkSmsOrders(auth.uid)
  return NextResponse.json({ orders, pricePerUnitKobo, maxRecipients })
}

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const body = await req.json()
    const { sender, message, transactionPin, recipientsText, recipients, batchId } = body ?? {}
    if (!sender || !message || !transactionPin) {
      return NextResponse.json({ error: "sender, message, and transactionPin are required" }, { status: 400 })
    }

    // Recipients come from one of three sources: pasted text, an explicit
    // (already normalized) array, or a saved contact batch.
    const maxRecipients = await getSettingNumber("bulk_sms_max_recipients", 500)
    let normalized: string[] = []
    if (Array.isArray(recipients) && recipients.length > 0) {
      const parsed = parseSmsRecipients(recipients.join(","), maxRecipients)
      normalized = parsed.valid
    } else if (typeof recipientsText === "string" && recipientsText.trim()) {
      const parsed = parseSmsRecipients(recipientsText, maxRecipients)
      normalized = parsed.valid
    } else if (typeof batchId === "string" && batchId) {
      const batch = await getContactBatch(auth.uid, batchId)
      if (!batch) return NextResponse.json({ error: "Contact group not found" }, { status: 404 })
      const parsed = parseSmsRecipients(batch.numbers.map((n) => n.phone).join(","), maxRecipients)
      normalized = parsed.valid
    } else {
      return NextResponse.json({ error: "Provide recipientsText, recipients, or batchId" }, { status: 400 })
    }

    if (normalized.length === 0) {
      return NextResponse.json({ error: "None of those numbers are valid Nigerian numbers" }, { status: 400 })
    }

    const result = await sendBulkSms({
      userId: auth.uid,
      sender: String(sender),
      recipients: normalized,
      message: String(message),
      transactionPin: String(transactionPin),
    })

    return NextResponse.json(
      { ...result, recipientCount: normalized.length, segmentation: segmentMessage(String(message)) },
      { status: result.success || result.needsReview ? 200 : 400 },
    )
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Bulk SMS send failed" }, { status: 500 })
  }
}

// GET with ?estimate=1&message=...&count=N returns a live price preview the
// page uses to show "you pay" before the PIN step. Kept on the same route to
// avoid a second file for a pure calculation.
export async function PUT(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error
  const body = await req.json().catch(() => ({}))
  const message = String(body?.message ?? "")
  const count = Math.max(0, Math.floor(Number(body?.count ?? 0)))
  const pricePerUnitKobo = await getSettingNumber("bulk_sms_price_per_unit_kobo", 400)
  const estimatedUnits = estimateUnits(message, count)
  return NextResponse.json({
    segmentation: segmentMessage(message),
    estimatedUnits,
    pricePerUnitKobo,
    totalKobo: estimatedUnits * pricePerUnitKobo,
  })
}
