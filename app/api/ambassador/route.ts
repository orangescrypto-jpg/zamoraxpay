// app/api/ambassador/route.ts
// Everything the /ambassador pages need for the signed-in user in ONE
// GET: program on/off, their application status (or "none"), the
// prefill profile for the apply form, and — once approved — the full
// dashboard payload (rate, this month's referrals vs next tier,
// earnings, withdrawable ambassador balance, payout history).

import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"
import { isFeatureEnabled } from "@/src/services/config"
import { getAmbassadorRecord, getAmbassadorDashboardData } from "@/src/services/ambassador"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  try {
    const programEnabled = await isFeatureEnabled("ambassador_program")
    const [userResult, record] = await Promise.all([
      d1Query("SELECT full_name, phone FROM users WHERE id = ?", [auth.uid]),
      getAmbassadorRecord(auth.uid),
    ])
    const user = userResult.results?.[0]

    let application: unknown = null
    if (record?.application) {
      try {
        application = JSON.parse(record.application)
      } catch {
        application = null // corrupt JSON never breaks the page
      }
    }

    const base = {
      programEnabled,
      status: record?.status ?? "none",
      application,
      rejectionReason: record?.rejection_reason ?? null,
      reviewedAt: record?.reviewed_at ?? null,
      appliedAt: record?.created_at ?? null,
      profile: { fullName: user?.full_name ?? null, phone: user?.phone ?? null },
    }

    // Dashboard numbers only exist for approved ambassadors; everyone
    // else gets the light payload (the apply page and the promo card
    // both run off this same endpoint).
    if (!programEnabled || record?.status !== "approved") {
      return NextResponse.json(base)
    }

    const dashboard = await getAmbassadorDashboardData(auth.uid)
    return NextResponse.json({ ...base, dashboard })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not load ambassador data" },
      { status: 500 },
    )
  }
}
