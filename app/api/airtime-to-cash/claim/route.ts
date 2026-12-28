// app/api/airtime-to-cash/claim/route.ts
// Debit-SMS claim upload (multipart/form-data, per their a2c-claim doc):
// transid + amount + sms_image (JPG/PNG/WEBP/HEIC, up to 5 MB) + optional
// sms_text. The image is forwarded to mySubwallet verbatim; it is never
// stored on our side.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { submitA2cClaim } from "@/src/services/airtimeToCashService"

const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic"])

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const form = await req.formData()
    const transferId = String(form.get("transferId") ?? "")
    const amount = Number(form.get("amount"))
    const smsText = form.get("smsText") ? String(form.get("smsText")) : undefined
    const image = form.get("smsImage")

    if (!transferId || !Number.isFinite(amount)) {
      return NextResponse.json({ error: "transferId and amount are required" }, { status: 400 })
    }
    if (!image || typeof image === "string") {
      return NextResponse.json({ error: "Upload the debit SMS screenshot" }, { status: 400 })
    }
    const mimeType = (image as File).type || "image/png"
    if (!ALLOWED_IMAGE_TYPES.has(mimeType)) {
      return NextResponse.json({ error: "The screenshot must be a JPG, PNG, WEBP or HEIC image" }, { status: 400 })
    }

    const buffer = Buffer.from(await (image as File).arrayBuffer())
    return NextResponse.json(
      await submitA2cClaim(
        auth.uid,
        transferId,
        amount,
        buffer.toString("base64"),
        mimeType,
        smsText,
      ),
      { status: 200 },
    )
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "The claim could not be submitted" }, { status: 500 })
  }
}
