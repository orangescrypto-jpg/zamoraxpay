// app/api/esim/my/[id]/topup-plans/route.ts
// Top-up bundle options for one of the user's own eSIMs.
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { listTopupPlans } from "@/src/services/esimService"

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const { id } = await params
  try {
    const plans = await listTopupPlans(auth.uid, id)
    return NextResponse.json({ plans })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load top-up plans" }, { status: 502 })
  }
}
