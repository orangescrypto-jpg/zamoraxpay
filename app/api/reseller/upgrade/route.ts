// app/api/reseller/upgrade/route.ts
// Upgrades a retail user to reseller tier by charging the flat upgrade
// fee from their wallet. BVN verification is optional and separate
// (see /api/reseller/bvn-verify) — it unlocks higher wholesale limits
// but is not required to become a reseller at the base tier.
//
// Concurrency-safe upgrade flow (D1 has no cross-statement transaction,
// so ordering + guards do the work):
//   1. A guarded `UPDATE ... WHERE tier = <pre-read tier> RETURNING id`
//      flips the tier first. Under two simultaneous requests only the
//      one whose guard still matches gets a row back; the other exits
//      with a clean 400 instead of both proceeding to charge.
//   2. The fee debit uses a DETERMINISTIC reference derived from the
//      user id (not a random uuid). debitWallet's UNIQUE(reference)
//      claim turns any duplicate attempt into an idempotent no-op, so
//      a double charge is structurally impossible.
//   3. If the debit cannot complete (insufficient funds, statement
//      error), the tier flip is rolled back so nobody lands on the
//      reseller tier without paying.

import { NextRequest, NextResponse } from "next/server"
import { requirePurchaser } from "@/lib/auth-server"
import { d1Query } from "@/lib/db"
import { debitWallet } from "@/src/services/wallet"
import { isFeatureEnabled } from "@/src/services/config"
import { getSettingNumber } from "@/src/services/siteSettings"

export async function POST(req: NextRequest) {
  // requirePurchaser (not requireAuth): this route spends the upgrade fee, so
  // an account whose phone is on the admin blocklist must not be able to
  // upgrade while blocked.
  const auth = await requirePurchaser(req)
  if (!auth.ok) return auth.error

  if (!(await isFeatureEnabled("reseller_upgrade"))) {
    return NextResponse.json({ error: "Reseller upgrades are currently unavailable" }, { status: 503 })
  }

  try {
    const userResult = await d1Query("SELECT tier FROM users WHERE id = ?", [auth.uid])
    const user = userResult.results?.[0]
    if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 })
    if (user.tier === "reseller") {
      return NextResponse.json({ error: "Account is already on the reseller tier" }, { status: 400 })
    }

    // Admin-editable via /admin/settings ("Reseller: Upgrade Fee"), falling
    // back to ₦3,000 only if the setting row is somehow missing.
    const upgradeFeeKobo = await getSettingNumber("reseller_upgrade_fee_kobo", 300_000)

    // Step 1: flip the tier under a guard that only one concurrent
    // request can satisfy (zero rows back means someone else just did).
    const tierFlip = await d1Query(
      "UPDATE users SET tier = 'reseller', updated_at = datetime('now') WHERE id = ? AND tier = ? RETURNING id",
      [auth.uid, user.tier],
    )
    if (!tierFlip.results?.length) {
      return NextResponse.json(
        { error: "Account is already on the reseller tier or an upgrade is in progress" },
        { status: 400 },
      )
    }

    // Step 2: charge the fee against a deterministic reference.
    const revertTier = async () => {
      await d1Query("UPDATE users SET tier = ?, updated_at = datetime('now') WHERE id = ?", [
        user.tier,
        auth.uid,
      ])
    }

    let debit
    try {
      debit = await debitWallet({
        userId: auth.uid,
        amountKobo: upgradeFeeKobo,
        type: "reseller_upgrade",
        reference: `ZPRSU-${auth.uid}`,
      })
    } catch (err) {
      // The debit statement itself failed: undo the tier flip so the
      // account never shows reseller pricing it did not pay for.
      await revertTier()
      throw err
    }

    if (!debit.success) {
      // Insufficient funds or a rejected guard: undo the tier flip.
      await revertTier()
      return NextResponse.json({ error: debit.message ?? "Insufficient wallet balance for upgrade fee" }, { status: 400 })
    }

    return NextResponse.json({
      success: true,
      message: "Account upgraded to reseller tier. Wholesale pricing is now active.",
      newBalanceKobo: debit.newBalanceKobo,
    })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Upgrade failed" }, { status: 500 })
  }
}
