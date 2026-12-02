// app/api/admin/ambassadors/tiers/route.ts
// CRUD for ambassador_tiers (label, min qualifying referrals/month,
// bonus amount, enable/disable).
//
//   POST   create
//   PATCH  update (any subset of the fields)
//   DELETE ?id= remove
//
// A tier with payouts recorded against it can NOT be hard-deleted:
// ambassador_tier_payouts.tier_id REFERENCES it, and those rows are the
// double-pay guard for the monthly payout job. Disable it instead.

import { NextRequest, NextResponse } from "next/server"
import { randomUUID } from "crypto"
import { requireAdmin } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"

async function validateTierFields(body: any, requireAll: boolean) {
  const errors: string[] = []
  if (requireAll || body.label !== undefined) {
    if (typeof body.label !== "string" || !body.label.trim() || body.label.trim().length > 60) {
      errors.push("Label is required (max 60 characters)")
    }
  }
  if (requireAll || body.minReferrals !== undefined) {
    if (!Number.isInteger(body.minReferrals) || body.minReferrals < 1) {
      errors.push("Minimum referrals must be a whole number of at least 1")
    }
  }
  if (requireAll || body.bonusKobo !== undefined) {
    if (!Number.isInteger(body.bonusKobo) || body.bonusKobo <= 0) {
      errors.push("Bonus must be a positive whole number of kobo")
    }
  }
  return errors
}

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const body = await req.json()
    const errors = await validateTierFields(body, true)
    if (errors.length) return NextResponse.json({ error: errors.join("; ") }, { status: 400 })

    const id = randomUUID()
    await d1Query(
      `INSERT INTO ambassador_tiers (id, label, min_referrals_per_month, bonus_kobo, is_enabled)
       VALUES (?, ?, ?, ?, ?)`,
      [id, body.label.trim(), body.minReferrals, body.bonusKobo, body.isEnabled === false ? 0 : 1],
    )
    await audit(auth.uid, "ambassador.tier.create", id, null, body)
    return NextResponse.json({ success: true, id, message: "Tier created." })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Create failed" }, { status: 400 })
  }
}

export async function PATCH(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const body = await req.json()
    if (!body.id) return NextResponse.json({ error: "id is required" }, { status: 400 })
    const errors = await validateTierFields(body, false)
    if (errors.length) return NextResponse.json({ error: errors.join("; ") }, { status: 400 })

    const sets: string[] = []
    const params: unknown[] = []
    if (body.label !== undefined) {
      sets.push("label = ?")
      params.push(String(body.label).trim())
    }
    if (body.minReferrals !== undefined) {
      sets.push("min_referrals_per_month = ?")
      params.push(body.minReferrals)
    }
    if (body.bonusKobo !== undefined) {
      sets.push("bonus_kobo = ?")
      params.push(body.bonusKobo)
    }
    if (body.isEnabled !== undefined) {
      sets.push("is_enabled = ?")
      params.push(body.isEnabled ? 1 : 0)
    }
    if (sets.length === 0) return NextResponse.json({ error: "Nothing to update" }, { status: 400 })

    await d1Query(`UPDATE ambassador_tiers SET ${sets.join(", ")} WHERE id = ?`, [...params, body.id])
    await audit(auth.uid, "ambassador.tier.update", body.id, null, body)
    return NextResponse.json({ success: true, message: "Tier updated." })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Update failed" }, { status: 400 })
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const id = new URL(req.url).searchParams.get("id")
    if (!id) return NextResponse.json({ error: "id query parameter is required" }, { status: 400 })

    const used = await d1Query("SELECT COUNT(*) AS count FROM ambassador_tier_payouts WHERE tier_id = ?", [id])
    if ((used.results?.[0]?.count ?? 0) > 0) {
      return NextResponse.json(
        { error: "This tier has payouts recorded against it and cannot be deleted (those rows are the double-pay guard). Disable it instead." },
        { status: 400 },
      )
    }

    await d1Query("DELETE FROM ambassador_tiers WHERE id = ?", [id])
    await audit(auth.uid, "ambassador.tier.delete", id, null, null)
    return NextResponse.json({ success: true, message: "Tier deleted." })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Delete failed" }, { status: 400 })
  }
}

async function audit(adminId: string, action: string, targetId: string | null, before: unknown, after: unknown) {
  try {
    await d1Query(
      `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, before_json, after_json)
       VALUES (?, ?, ?, 'ambassador_tiers', ?, ?, ?)`,
      [randomUUID(), adminId, action, targetId, before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after)],
    )
  } catch (err) {
    console.error("[admin/ambassadors/tiers] audit log write failed:", err)
  }
}
