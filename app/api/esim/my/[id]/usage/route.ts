// app/api/esim/my/[id]/usage/route.ts
// Owner-scoped live usage for one eSIM (used + remaining data bar).
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { getEsimUsage } from "@/src/services/esimService"

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const { id } = await params
  try {
    const usage = await getEsimUsage(auth.uid, id)
    if (!usage) return NextResponse.json({ error: "eSIM not found or not yet provisioned" }, { status: 404 })
    return NextResponse.json({ usage })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load usage" }, { status: 502 })
  }
}
