// app/api/ambassador/payout/[id]/cancel/route.ts
// Lets an ambassador cancel their OWN still-pending payout request —
// the held amount is credited straight back to the wallet (spendable
// on bills again), instead of making them wait for an admin to reject
// it. See cancelAmbassadorPayout in src/services/withdrawals.ts for
// the money-movement details and its scoping guarantees.

import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { cancelAmbassadorPayout } from "@/src/services/withdrawals"

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const { id } = await params
  if (!id) return NextResponse.json({ success: false, message: "Payout id is required" }, { status: 400 })

  try {
    const result = await cancelAmbassadorPayout(id, auth.uid)
    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json(
      { success: false, message: err instanceof Error ? err.message : "Could not cancel payout request" },
      { status: 500 },
    )
  }
}
