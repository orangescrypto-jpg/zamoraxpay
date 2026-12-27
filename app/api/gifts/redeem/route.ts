// app/api/gifts/redeem/route.ts
// Step 3 of redemption: atomically claim the gift, then deliver it.
//   - claimGiftForRedemption's guarded UPDATE makes a double-redeem race
//     impossible (zero rows = someone else got it).
//   - fulfillGift NEVER debits a wallet and NEVER pays cashback/referral/
//     ambassador/spin rewards (see src/services/giftFulfillment.ts).
//   - Blocked numbers and suspended/frozen accounts are refused by
//     requirePurchaser; new accounts are limited by
//     isNewAccountRedeemLimited inside this route.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"
import {
  claimGift,
  releaseClaimForGift,
  isRedeemRateLimited,
  isNewAccountRedeemLimited,
  flagSelfGiftPattern,
  logGiftAttempt,
} from "@/src/services/gifts"
import { fulfillGift } from "@/src/services/giftFulfillment"

const AIRTIME_NETWORKS = ["MTN", "Airtel", "Glo", "9mobile"]

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const body = await req.json()
    const code = String(body?.code ?? "")
    // deliveryPhone: phone (airtime/data), smartcard (cable), meter
    // (electricity); unused for wallet_fund and exam_pin.
    const deliveryPhone = body?.deliveryPhone ? String(body.deliveryPhone).trim() : ""
    const meterType = body?.meterType === "postpaid" ? "postpaid" : "prepaid"

    if (!code.trim()) {
      return NextResponse.json({ error: "code is required" }, { status: 400 })
    }

    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null
    const deviceHash = req.headers.get("x-zp-device")

    if (await isRedeemRateLimited(auth.uid, ip)) {
      await logGiftAttempt({ userId: auth.uid, ip, deviceHash, action: "redeem", success: false, detail: "rate_limited" })
      return NextResponse.json({ error: "Too many redemption attempts. Please wait an hour and try again." }, { status: 429 })
    }

    const userRow = (await d1Query("SELECT phone, status, created_at FROM users WHERE id = ?", [auth.uid])).results?.[0]
    if (!userRow) return NextResponse.json({ error: "Account not found" }, { status: 404 })
    if (userRow.status !== "active") {
      return NextResponse.json({ error: "Your account cannot redeem gifts. Please contact support." }, { status: 403 })
    }
    if (await isNewAccountRedeemLimited(auth.uid, String(userRow.created_at))) {
      return NextResponse.json(
        { error: "New accounts can redeem a limited number of gifts per day. Please try again tomorrow." },
        { status: 403 },
      )
    }

    // Atomic claim. Zero rows changed means somebody else got there first.
    const claim = await claimGift(code, auth.uid)
    if (claim.outcome === "not_found") {
      await logGiftAttempt({ userId: auth.uid, ip, deviceHash, action: "redeem_fail", success: false, detail: "invalid_code" })
      return NextResponse.json({ error: "This code is not valid. Check the code and try again." }, { status: 400 })
    }
    if (claim.outcome === "already_redeemed_by_you") {
      return NextResponse.json({ error: "You have already redeemed this gift." }, { status: 400 })
    }
    if (claim.outcome === "fully_redeemed") {
      return NextResponse.json({ error: "This gift has been fully redeemed." }, { status: 400 })
    }
    if (claim.outcome === "own_gift") {
      return NextResponse.json({ error: "You created this gift, so you cannot redeem it yourself." }, { status: 400 })
    }
    if (claim.outcome === "already_redeemed") {
      return NextResponse.json({ error: "This gift has already been redeemed." }, { status: 400 })
    }
    if (claim.outcome === "expired") {
      return NextResponse.json({ error: "This gift has expired. Ask the sender for a new one." }, { status: 400 })
    }
    if (claim.outcome !== "claimed" || !claim.gift) {
      return NextResponse.json({ error: "This gift is not available to redeem." }, { status: 400 })
    }

    const gift = claim.gift
    const giftType = gift.type as string

    // Delivery details by gift type. Airtime and data need a phone number,
    // cable a smartcard number, electricity a meter number. Wallet fund and
    // exam PIN need nothing.
    let deliveryTarget = ""
    let networkOverride: string | null = null
    if (giftType === "airtime" || giftType === "data") {
      deliveryTarget = deliveryPhone
    } else if (giftType === "cable") {
      deliveryTarget = deliveryPhone
    } else if (giftType === "electricity") {
      deliveryTarget = deliveryPhone
      // Electricity stores the meter type as its plan_code, locked at
      // creation - the redeemer cannot change it, but confirm the prepaid
      // shape matches what was locked.
      if (gift.plan_code === "postpaid" && meterType !== "postpaid") {
        await releaseClaimForGift(gift.id as string, auth.uid, "meter type mismatch")
        return NextResponse.json({ error: "This gift is for a postpaid meter. Please confirm the meter type and try again." }, { status: 400 })
      }
    }
    if (giftType === "airtime") {
      // Redeemer's own number by default; networkOverride comes from the
      // detected network the UI confirms before submitting.
      networkOverride = typeof body?.network === "string" && AIRTIME_NETWORKS.includes(body.network) ? body.network : null
      if (!deliveryTarget && typeof userRow.phone === "string") deliveryTarget = userRow.phone
    }

    const needsTarget = giftType === "airtime" || giftType === "data" || giftType === "cable" || giftType === "electricity"
    if (needsTarget && !deliveryTarget) {
      await releaseClaimForGift(gift.id as string, auth.uid, "missing delivery details")
      return NextResponse.json({ error: "Enter the delivery details to continue." }, { status: 400 })
    }

    // Fraud signal: same device/IP creating and redeeming on a different
    // new account. Records an open flag for review; never blocks by itself.
    await flagSelfGiftPattern(auth.uid, String(userRow.created_at), ip, deviceHash, gift.id as string)

    const result = await fulfillGift(
      {
        giftId: gift.id as string,
        redeemerUserId: auth.uid,
        redeemerPhone: deliveryTarget || userRow.phone || "",
        networkOverride,
        ip,
        deviceHash,
      },
    )

    if (!result.success && !result.pending) {
      // fulfillGift already released the claim - the gift is redeemable again.
      return NextResponse.json({ error: result.message, released: true }, { status: 400 })
    }

    return NextResponse.json({
      success: true,
      pending: result.pending,
      message: result.message,
      orderId: result.orderId,
      deliveredData: result.deliveredData ?? null,
    })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not redeem the gift" }, { status: 500 })
  }
}
