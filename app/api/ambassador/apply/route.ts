// app/api/ambassador/apply/route.ts
// Submit (or re-submit) an ambassador application. Validation lives in
// the service (validateAmbassadorApplication) so the stored JSON is
// always the normalized shape the admin review view expects. A rejected
// applicant can always re-apply — applyForAmbassador overwrites the
// rejected row; pending/approved/suspended are rejected here with a
// clear message.

import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { applyForAmbassador, validateAmbassadorApplication, type ApplyResult } from "@/src/services/ambassador"

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  let answers
  try {
    const body = await req.json()
    answers = validateAmbassadorApplication(body)
  } catch (err) {
    // Validation errors carry a user-facing message and are not server faults.
    return NextResponse.json({ success: false, message: err instanceof Error ? err.message : "Invalid application" }, { status: 400 })
  }

  try {
    const result: ApplyResult = await applyForAmbassador(auth.uid, answers)
    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json(
      { success: false, message: err instanceof Error ? err.message : "Could not submit your application" },
      { status: 500 },
    )
  }
}
