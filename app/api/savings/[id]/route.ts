// app/api/savings/[id]/route.ts
// RETENTION FEATURE; move money in/out of a savings vault (PIN-gated)
// and delete an empty vault. Both movements are atomic guarded updates
// with rollback; see src/services/savingsVault.ts for the money rules.
import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { deleteVault, lockFunds, unlockFunds } from "@/src/services/savingsVault"
import { isFeatureEnabled } from "@/src/services/config"

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  const enabled = await isFeatureEnabled("savings_vault")
  if (!enabled) return NextResponse.json({ error: "The savings vault is not available right now." }, { status: 403 })

  const { id } = await params
  try {
    const body = await req.json()
    const action = body.action
    const amountKobo = Number(body.amountKobo)
    const transactionPin = typeof body.transactionPin === "string" ? body.transactionPin : ""

    if (action !== "lock" && action !== "unlock") {
      return NextResponse.json({ error: "action must be 'lock' or 'unlock'" }, { status: 400 })
    }
    if (!Number.isInteger(amountKobo) || amountKobo <= 0 || !transactionPin) {
      return NextResponse.json({ error: "amountKobo (integer) and transactionPin are required" }, { status: 400 })
    }

    const result =
      action === "lock"
        ? await lockFunds(auth.uid, { vaultId: id, amountKobo, transactionPin })
        : await unlockFunds(auth.uid, { vaultId: id, amountKobo, transactionPin })

    if (!result.success) return NextResponse.json({ error: result.message }, { status: 400 })
    return NextResponse.json(result)
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Vault operation failed." }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  const enabled = await isFeatureEnabled("savings_vault")
  if (!enabled) return NextResponse.json({ error: "The savings vault is not available right now." }, { status: 403 })

  const { id } = await params
  const result = await deleteVault(auth.uid, id)
  if (!result.success) return NextResponse.json({ error: result.message }, { status: 400 })
  return NextResponse.json({ success: true, message: result.message })
}
