// app/api/gifts/check/route.ts
// Step 1 of redemption: what is this code and can it be claimed? Logged-in
// accounts only (no guest access), rate limited per account and per IP,
// with a short lock after repeated wrong codes. Never returns the
// creator's identity.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { checkGift, isCheckRateLimited, logGiftAttempt } from "@/src/services/gifts"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const body = await req.json()
    const code = String(body?.code ?? "")
    if (!code.trim()) {
      return NextResponse.json({ error: "code is required" }, { status: 400 })
    }

    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null
    const deviceHash = req.headers.get("x-zp-device")

    if (await isCheckRateLimited(auth.uid, ip)) {
      await logGiftAttempt({ userId: auth.uid, ip, deviceHash, action: "check", success: false, detail: "rate_limited" })
      return NextResponse.json(
        { error: "Too many code checks. Please wait a few minutes and try again." },
        { status: 429 },
      )
    }

    const result = await checkGift(code, auth.uid, ip, deviceHash)
    if (!result.found) {
      return NextResponse.json(
        {
          found: false,
          status: "invalid",
          message: "This code is not valid. Check the code and try again.",
        },
        { status: 200 },
      )
    }
    if (result.isShared && result.isCreator) {
      return NextResponse.json({ found: true, status: "cancelled", message: "You created this gift, so you cannot redeem it yourself." })
    }
    if (result.isShared && result.alreadyRedeemedByYou) {
      return NextResponse.json({ found: true, status: "redeemed", message: "You have already redeemed this gift." })
    }
    if (result.status !== "active") {
      const messages: Record<string, string> = {
        redeemed: result.isShared ? "This gift has been fully redeemed." : "This gift has already been redeemed.",
        expired: "This gift has expired. Ask the sender for a new one.",
        cancelled: "This gift was cancelled by the sender.",
        redeeming: "This gift is being redeemed right now. Please try again in a few minutes.",
      }
      return NextResponse.json({
        found: true,
        status: result.status,
        message: messages[result.status] ?? "This gift is not available.",
      })
    }

    return NextResponse.json({
      found: true,
      status: "active",
      type: result.type,
      typeLabel: result.typeLabel,
      networkOrBiller: result.networkOrBiller,
      planLabel: result.planLabel,
      amountLabel: result.amountLabel,
      quantity: result.quantity,
      sharedMessage: result.sharedMessage,
      expiresAt: result.expiresAt,
      isShared: result.isShared ?? false,
      slotsLeft: result.slotsLeft ?? null,
      maxRedemptions: result.maxRedemptions ?? null,
    })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not check the code" }, { status: 500 })
  }
}
