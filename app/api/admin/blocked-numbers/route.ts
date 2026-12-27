// app/api/admin/blocked-numbers/route.ts
// Staff (moderator and up) can list, block and unblock phone numbers.
import { NextRequest, NextResponse } from "next/server"
import { requireStaff } from "@/lib/auth-server"
import { blockNumber, listBlockedNumbers, unblockNumber } from "@/src/services/blockedNumbers"

export async function GET(req: NextRequest) {
  const auth = await requireStaff(req)
  if (!auth.ok) return auth.error
  try {
    return NextResponse.json({ numbers: await listBlockedNumbers() })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load blocked numbers. Has the migration been run?" }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireStaff(req)
  if (!auth.ok) return auth.error
  try {
    const { phone, reason } = await req.json()
    const result = await blockNumber(String(phone ?? ""), typeof reason === "string" ? reason : "", auth.uid)
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: 400 })
    return NextResponse.json({ success: true })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not block this number" }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await requireStaff(req)
  if (!auth.ok) return auth.error
  try {
    const phone = req.nextUrl.searchParams.get("phone") ?? ""
    if (!(await unblockNumber(phone, auth.uid))) return NextResponse.json({ error: "Invalid phone number" }, { status: 400 })
    return NextResponse.json({ success: true })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not unblock this number" }, { status: 500 })
  }
}
