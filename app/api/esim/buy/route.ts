// app/api/esim/buy/route.ts
// eSIM purchase. SAFETY: the provider's buy endpoint has NO request-id and
// is NOT idempotent - this route calls the provider exactly once and never
// auto-retries. On an unknown outcome the order goes to needs_review; the
// user is told NOT to retry.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { buyEsim } from "@/src/services/esimService"

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  try {
    const { packageId, transactionPin } = await req.json()
    if (!packageId || !transactionPin) {
      return NextResponse.json({ error: "packageId and transactionPin are required" }, { status: 400 })
    }

    const result = await buyEsim({ userId: auth.uid, packageId: String(packageId), transactionPin: String(transactionPin) })
    return NextResponse.json(result, { status: result.success ? 200 : 400 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "eSIM purchase failed" }, { status: 500 })
  }
}
