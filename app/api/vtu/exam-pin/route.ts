// app/api/vtu/exam-pin/route.ts
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { runPurchaseFlow } from "@/src/services/purchaseFlow"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const { examBody, pinType, quantity, transactionPin, promoCode } = await req.json()
    if (!examBody || !pinType || !quantity || !transactionPin) {
      return NextResponse.json(
        { error: "examBody, pinType, quantity, and transactionPin are required" },
        { status: 400 },
      )
    }
    // JAMB sells three extra real products beyond the usual
    // registration/result_checker pair — see classifyExamPinType in
    // providerPlanSync.ts and PIN_TYPE_LABELS in the exam-pin page for
    // why these exist. Accepted for every exam body here (not just
    // JAMB) since this is just validating the shape of the request;
    // runPurchaseFlow will simply find no provider mapping/pricing row
    // for e.g. WAEC + "mock_only" and fail with a clear "not available"
    // message rather than a purchase actually going through.
    const VALID_PIN_TYPES = new Set([
      "registration",
      "registration_with_mock",
      "registration_without_mock",
      "mock_only",
      "result_checker",
    ])
    if (!VALID_PIN_TYPES.has(pinType)) {
      return NextResponse.json(
        {
          error:
            "pinType must be one of: registration, registration_with_mock, registration_without_mock, mock_only, result_checker",
        },
        { status: 400 },
      )
    }

    const result = await runPurchaseFlow({
      userId: auth.uid,
      serviceType: "exam_pin",
      networkOrBiller: examBody, // 'WAEC' | 'NECO' | 'JAMB' | 'NABTEB'
      recipient: "self", // no per-user recipient number for PINs
      planCode: pinType, // "registration" | "result_checker" — real plan code now, drives pricing + provider plan mapping
      quantity,
      transactionPin,
      // RETENTION FEATURE: promo code, re-validated server-side in purchaseFlow.
      promoCode: typeof promoCode === "string" ? promoCode.trim().toUpperCase().slice(0, 24) : undefined,
    })

    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Purchase failed" }, { status: 500 })
  }
}
