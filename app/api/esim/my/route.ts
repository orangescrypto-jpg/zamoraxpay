// app/api/esim/my/route.ts
// The signed-in user's eSIMs. activation_code / universal_link are secrets:
// they are returned ONLY to the owner (every query is scoped by user_id),
// never logged, never included in analytics or notifications.
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { listMyEsims } from "@/src/services/esimService"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const esims = await listMyEsims(auth.uid)
  return NextResponse.json({ esims })
}
