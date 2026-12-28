// app/api/savings/route.ts
// RETENTION FEATURE; savings vault list/create. All money movement
// (lock/unlock) lives in /api/savings/[id] and requires the transaction
// PIN; this route only reads and creates the named pots.
import { NextRequest, NextResponse } from "next/server"
import { requireAuth, requirePurchaser } from "@/lib/auth-server"
import { createVault, listVaults } from "@/src/services/savingsVault"
import { isFeatureEnabled } from "@/src/services/config"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const enabled = await isFeatureEnabled("savings_vault")
  if (!enabled) return NextResponse.json({ error: "The savings vault is not available right now." }, { status: 403 })

  const vaults = await listVaults(auth.uid)
  return NextResponse.json({ vaults })
}

export async function POST(req: NextRequest) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  const enabled = await isFeatureEnabled("savings_vault")
  if (!enabled) return NextResponse.json({ error: "The savings vault is not available right now." }, { status: 403 })

  try {
    const body = await req.json()
    const result = await createVault(auth.uid, {
      name: typeof body.name === "string" ? body.name : "",
      targetKobo: body.targetKobo !== undefined && body.targetKobo !== null && body.targetKobo !== "" ? Number(body.targetKobo) : 0,
      lockedUntil: typeof body.lockedUntil === "string" ? body.lockedUntil : null,
    })
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: 400 })
    return NextResponse.json({ success: true, id: result.id, message: result.message })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not create the vault." }, { status: 500 })
  }
}
