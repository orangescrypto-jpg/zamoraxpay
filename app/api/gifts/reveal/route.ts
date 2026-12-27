// app/api/gifts/reveal/route.ts
// Lets the CREATOR see one of their own codes again (AES-GCM copy on the
// gift row). Never works for a code the caller did not create.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { revealMyGiftCode } from "@/src/services/gifts"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error
  try {
    const body = await req.json()
    const giftId = String(body?.giftId ?? "")
    if (!giftId) return NextResponse.json({ error: "giftId is required" }, { status: 400 })
    const code = await revealMyGiftCode(auth.uid, giftId)
    if (!code) {
      return NextResponse.json({ error: "The code could not be recovered. Contact support with the gift id." }, { status: 404 })
    }
    return NextResponse.json({ code })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not reveal the code" }, { status: 500 })
  }
}
