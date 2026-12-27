// app/api/wallet/transfer/lookup/route.ts
// GET ?phone= -> { fullName, phoneMasked } only. Never returns the full
// phone number or any account id, so the UI can show "Confirm send to
// Ade***** O." before submit. Rate limited per user per minute to make
// phone-number enumeration impractical.
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { findTransferRecipient } from "@/src/services/walletTransfer"
import { logGiftAttempt } from "@/src/services/gifts"

const LOOKUP_MAX_PER_MINUTE = 6

function maskName(fullName: string | null): string {
  if (!fullName || !fullName.trim()) return "ZamoraxPay user"
  const parts = fullName.trim().split(/\s+/)
  const first = parts[0] ?? ""
  const maskedFirst = first.length > 2 ? `${first.slice(0, 3)}${"*".repeat(Math.max(1, first.length - 3))}` : first
  const lastInitial = parts.length > 1 ? ` ${parts[parts.length - 1].charAt(0).toUpperCase()}.` : ""
  return `${maskedFirst}${lastInitial}`
}

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "")
  if (digits.length < 7) return "hidden"
  return `${digits.slice(0, 4)}***${digits.slice(-3)}`
}

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  try {
    const phone = req.nextUrl.searchParams.get("phone") ?? ""
    if (phone.replace(/\D/g, "").length < 10) {
      return NextResponse.json({ error: "Enter a valid phone number" }, { status: 400 })
    }

    // Enumeration guard: count this user's lookups in the last minute via
    // the gift_attempts audit table (a generic rate-limit ledger).
    const recent = await (async () => {
      const { d1Query } = await import("@/lib/d1")
      const r = await d1Query(
        `SELECT COUNT(*) AS n FROM gift_attempts
          WHERE action = 'transfer_lookup' AND user_id = ? AND created_at > datetime('now', '-60 seconds')`,
        [auth.uid],
      )
      return Number(r.results?.[0]?.n ?? 0)
    })()
    if (recent >= LOOKUP_MAX_PER_MINUTE) {
      return NextResponse.json({ error: "Too many lookups. Please wait a minute and try again." }, { status: 429 })
    }

    const recipient = await findTransferRecipient(phone)
    await logGiftAttempt({ userId: auth.uid, action: "transfer_lookup", success: Boolean(recipient) })

    if (!recipient) {
      // 200 with found:false keeps the response shape stable and avoids
      // letting status codes confirm which numbers exist faster than the
      // rate limit already allows.
      return NextResponse.json({ found: false })
    }
    return NextResponse.json({
      found: true,
      fullName: maskName(recipient.fullName),
      phoneMasked: maskPhone(String(phone)),
    })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Lookup failed" }, { status: 500 })
  }
}
