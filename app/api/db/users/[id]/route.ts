// app/api/db/users/[id]/route.ts
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { d1Query } from "@/lib/db"
import { createServiceRoleClient } from "@/src/services/providers/supabase/server"

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const { id } = await params
  if (auth.uid !== id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  const result = await d1Query("SELECT * FROM users WHERE id = ?", [id])
  const row = result.results?.[0]
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 })

  // Email verification truth lives in Supabase, not D1 — D1 only mirrors
  // profile fields. Whether this is populated depends entirely on the
  // "Confirm email" setting in the Supabase dashboard.
  let emailConfirmed = false
  try {
    const supabase = createServiceRoleClient()
    const { data } = await supabase.auth.admin.getUserById(id)
    emailConfirmed = !!data.user?.email_confirmed_at
  } catch {
    // If this lookup fails for any reason, default to false rather than
    // block the whole profile response.
  }

  // Admin status lives in a separate table — most users won't have a
  // row here at all, which is the expected (non-admin) case.
  let adminRole: string | null = null
  try {
    const adminResult = await d1Query("SELECT role FROM admin_users WHERE id = ? LIMIT 1", [id])
    adminRole = adminResult.results?.[0]?.role ?? null
  } catch {
    // Same defensive default as emailConfirmed above — a lookup failure
    // here should never block the whole profile response.
  }

  return NextResponse.json({
    id: row.id,
    phone: row.phone,
    email: row.email,
    fullName: row.full_name,
    emailConfirmed,
    hasTransactionPin: !!row.transaction_pin_hash,
    tier: row.tier,
    status: row.status,
    referralCode: row.referral_code,
    createdAt: row.created_at,
    adminRole,
  })
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const { id } = await params
  if (auth.uid !== id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  try {
    const updates = await req.json()
    const sets: string[] = []
    const values: unknown[] = []

    if (updates.fullName !== undefined) {
      sets.push("full_name = ?")
      values.push(updates.fullName)
    }
    if (updates.phone !== undefined) {
      sets.push("phone = ?")
      values.push(updates.phone)
    }

    // ── Email change (VERIFIED) ─────────────────────────────────────
    // SECURITY: an unverified self-service email write is dangerous
    // here because the Nomba webhook's fallback path resolves unknown
    // payments by matching the paying customer's email against D1
    // users.email - a user (or an attacker with a stolen session) could
    // set their email to another account's address and catch that
    // account's misattributed credits. So changing email now requires
    // three things, enforced server-side:
    //   1. the account password (re-authentication for the session),
    //   2. a well-formed email address,
    //   3. uniqueness - Supabase rejects a duplicate, and its error is
    //      surfaced instead of silently overwriting.
    // The address is ALSO updated in Supabase auth (the login identity),
    // so D1 and Supabase never disagree about who this account is.
    if (updates.email !== undefined) {
      const newEmail = String(updates.email ?? "").trim().toLowerCase()
      const currentPassword = typeof updates.currentPassword === "string" ? updates.currentPassword : ""
      if (!currentPassword) {
        return NextResponse.json(
          { error: "Enter your account password to change your email address." },
          { status: 400 },
        )
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(newEmail)) {
        return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 })
      }

      // Re-authenticate: verify the supplied password against Supabase
      // using the anon key (same mechanism the login route uses). We
      // need the account's Supabase email - which for every account is
      // the signup email still on file in D1 (email changes now go
      // through this verified path only).
      const userRow = await d1Query("SELECT email FROM users WHERE id = ?", [id])
      const supabaseEmail = userRow.results?.[0]?.email
      if (!supabaseEmail) {
        return NextResponse.json({ error: "Account not found" }, { status: 404 })
      }
      const { createClient: createAnonClient } = await import("@supabase/supabase-js")
      const anon = createAnonClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        { auth: { autoRefreshToken: false, persistSession: false } },
      )
      const { error: pwError } = await anon.auth.signInWithPassword({
        email: supabaseEmail,
        password: currentPassword,
      })
      if (pwError) {
        return NextResponse.json({ error: "Password is incorrect." }, { status: 403 })
      }

      // Sync the new address into Supabase auth. email_confirm: true is
      // deliberate: the password check above just proved ownership, and
      // without it an unconfirmed address would lock the user out of
      // login when the Supabase project has "Confirm email" enabled.
      const supabase = createServiceRoleClient()
      const { error: adminError } = await supabase.auth.admin.updateUserById(id, {
        email: newEmail,
        email_confirm: true,
      })
      if (adminError) {
        const alreadyTaken = /already.*(registered|in use|exists)|duplicate/i.test(adminError.message ?? "")
        return NextResponse.json(
          { error: alreadyTaken ? "That email address is already registered to another account." : "Could not update your email. Please try again." },
          { status: 409 },
        )
      }

      sets.push("email = ?")
      values.push(newEmail)
    }

    if (sets.length === 0) return NextResponse.json({ error: "No valid fields to update" }, { status: 400 })

    sets.push("updated_at = datetime('now')")
    values.push(id)

    try {
      await d1Query(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`, values)
    } catch (dbErr) {
      // Same UNIQUE(phone) constraint signup relies on — surface it as
      // a friendly message instead of a raw SQLite error string.
      const message =
        dbErr instanceof Error && dbErr.message.includes("UNIQUE constraint failed: users.phone")
          ? "This phone number is already registered to another account."
          : "Update failed"
      return NextResponse.json({ error: message }, { status: 409 })
    }

    return NextResponse.json({ success: true })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Update failed" }, { status: 500 })
  }
}
