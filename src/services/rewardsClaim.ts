// src/services/rewardsClaim.ts
// Service abstraction layer — claiming earned rewards into the wallet.
//
// Daily streak check-ins, referral bonuses, and cashback awards are
// now recorded as UNCLAIMED against their own ledger row
// (daily_streak_checkins, referrals, cashback_awards). None of them
// touch the wallet until the user actively claims from the Rewards
// page. Claiming calls creditWallet(), which is what makes the credit
// show up in wallet_transactions (and therefore transaction history
// and the dashboard). Claimed credits of these three types form the
// REWARDS withdrawal pool (see getRewardsWithdrawableBalance in
// withdrawals.ts): they are spendable AND cashable-out through the
// standard rewards withdrawal flow. Unclaimed balances are never
// counted toward that pool - only what has actually been claimed.
//
// Signup bonus and weekend bonus are unaffected — they still credit
// the wallet directly at the moment they're awarded.

import { d1Query } from "@/lib/d1"
import { creditWallet } from "@/src/services/wallet"

export interface UnclaimedSummary {
  cashbackUnclaimedKobo: number
  referralUnclaimedKobo: number
  streakUnclaimedKobo: number
}

export interface ClaimResult {
  success: boolean
  message: string
  amountKobo?: number
}

/** Totals across all three reward sources, for the Rewards page header.
 *  One UNION ALL pass instead of three separate queries - a third of the
 *  D1 invocations for the same numbers. */
export async function getUnclaimedSummary(userId: string, nativeDB?: any): Promise<UnclaimedSummary> {
  const result = await d1Query(
    `SELECT 'cashback' AS kind, COALESCE(SUM(amount_kobo), 0) AS total FROM cashback_awards WHERE user_id = ? AND claimed = 0
     UNION ALL
     SELECT 'referral' AS kind, COALESCE(SUM(bonus_kobo), 0) AS total FROM referrals WHERE referrer_user_id = ? AND bonus_awarded = 1 AND claimed = 0
     UNION ALL
     SELECT 'streak' AS kind, COALESCE(SUM(amount_kobo), 0) AS total FROM daily_streak_checkins WHERE user_id = ? AND claimed = 0`,
    [userId, userId, userId],
    nativeDB,
  )
  const byKind = new Map<string, number>((result.results ?? []).map((r: any) => [r.kind, Number(r.total) || 0]))

  return {
    cashbackUnclaimedKobo: byKind.get("cashback") ?? 0,
    referralUnclaimedKobo: byKind.get("referral") ?? 0,
    streakUnclaimedKobo: byKind.get("streak") ?? 0,
  }
}

/**
 * Rolls back an in-memory claim if crediting the wallet failed. Without
 * this, the rows stay claimed=1 forever while the wallet never received
 * the money - the reward is silently burned. Re-unclaiming exactly the
 * ids THIS call flipped (the claim UPDATE is atomic, so no other call
 * could have taken them) makes the reward claimable again on retry.
 * Idempotent + guarded with AND claimed = 1 so a concurrent successful
 * claim is never un-claimed by this cleanup.
 */
async function unclaimRows(
  table: "cashback_awards" | "referrals" | "daily_streak_checkins",
  ids: unknown[],
  nativeDB?: any,
): Promise<void> {
  if (ids.length === 0) return
  const placeholders = ids.map(() => "?").join(", ")
  await d1Query(
    `UPDATE ${table} SET claimed = 0, claimed_at = NULL WHERE id IN (${placeholders}) AND claimed = 1`,
    ids,
    nativeDB,
  ).catch((err) => console.error(`[rewardsClaim] Failed to roll back claim in ${table}:`, err))
}

/** Claims all unclaimed cashback awards for a user in one credit. */
export async function claimCashback(userId: string, nativeDB?: any): Promise<ClaimResult> {
  // Claim-and-lock in one atomic statement: the WHERE claimed = 0 means
  // only one concurrent call can ever flip a given row to claimed = 1,
  // so RETURNING tells us exactly (and only) what THIS call won. A
  // second, racing call sees zero rows returned and safely no-ops
  // instead of crediting the wallet a second time.
  const claimedResult = await d1Query(
    `UPDATE cashback_awards SET claimed = 1, claimed_at = datetime('now')
     WHERE user_id = ? AND claimed = 0
     RETURNING id, amount_kobo`,
    [userId],
    nativeDB,
  )
  const rows = claimedResult.results ?? []
  if (rows.length === 0) {
    return { success: false, message: "No cashback available to claim" }
  }

  const totalKobo = rows.reduce((sum: number, r: any) => sum + r.amount_kobo, 0)
  if (totalKobo <= 0) {
    return { success: false, message: "No cashback available to claim" }
  }

  const claimReference = `ZPCBCLAIM-${userId}-${Date.now()}`

  try {
    await creditWallet(
      {
        userId,
        amountKobo: totalKobo,
        type: "cashback",
        reference: claimReference,
        metadata: { kind: "cashback_claim", awardIds: rows.map((r: any) => r.id) },
      },
      nativeDB,
    )
  } catch (err) {
    // The credit failed - put the awards back so the user can retry
    // instead of the money silently burning (claimed but never paid).
    await unclaimRows("cashback_awards", rows.map((r: any) => r.id), nativeDB)
    throw err
  }

  return { success: true, message: "Cashback claimed to your wallet", amountKobo: totalKobo }
}

/** Claims all unclaimed, qualified referral bonuses for a user in one credit. */
export async function claimReferralBonus(userId: string, nativeDB?: any): Promise<ClaimResult> {
  // Same atomic claim-and-lock pattern as claimCashback: the UPDATE's
  // WHERE claimed = 0 is what prevents a double credit from a racing
  // second call, and RETURNING tells us exactly what THIS call claimed.
  const claimedResult = await d1Query(
    `UPDATE referrals SET claimed = 1, claimed_at = datetime('now')
     WHERE referrer_user_id = ? AND bonus_awarded = 1 AND claimed = 0
     RETURNING id, bonus_kobo`,
    [userId],
    nativeDB,
  )
  const rows = claimedResult.results ?? []
  if (rows.length === 0) {
    return { success: false, message: "No referral bonus available to claim" }
  }

  const totalKobo = rows.reduce((sum: number, r: any) => sum + r.bonus_kobo, 0)
  if (totalKobo <= 0) {
    return { success: false, message: "No referral bonus available to claim" }
  }

  const claimReference = `ZPREFCLAIM-${userId}-${Date.now()}`

  try {
    await creditWallet(
      {
        userId,
        amountKobo: totalKobo,
        type: "referral_bonus",
        reference: claimReference,
        metadata: { kind: "referral_claim", referralIds: rows.map((r: any) => r.id) },
      },
      nativeDB,
    )
  } catch (err) {
    // Credit failed - roll the referral bonuses back to unclaimed.
    await unclaimRows("referrals", rows.map((r: any) => r.id), nativeDB)
    throw err
  }

  return { success: true, message: "Referral bonus claimed to your wallet", amountKobo: totalKobo }
}

/** Claims all unclaimed daily streak check-in rewards for a user in one credit. */
export async function claimStreakReward(userId: string, nativeDB?: any): Promise<ClaimResult> {
  // Same atomic claim-and-lock pattern as claimCashback/claimReferralBonus.
  const claimedResult = await d1Query(
    `UPDATE daily_streak_checkins SET claimed = 1, claimed_at = datetime('now')
     WHERE user_id = ? AND claimed = 0
     RETURNING id, amount_kobo`,
    [userId],
    nativeDB,
  )
  const rows = claimedResult.results ?? []
  if (rows.length === 0) {
    return { success: false, message: "No check-in reward available to claim" }
  }

  const totalKobo = rows.reduce((sum: number, r: any) => sum + r.amount_kobo, 0)
  if (totalKobo <= 0) {
    return { success: false, message: "No check-in reward available to claim" }
  }

  const claimReference = `ZPDSCLAIM-${userId}-${Date.now()}`

  try {
    await creditWallet(
      {
        userId,
        amountKobo: totalKobo,
        type: "daily_streak",
        reference: claimReference,
        metadata: { kind: "streak_claim", checkinIds: rows.map((r: any) => r.id) },
      },
      nativeDB,
    )
  } catch (err) {
    // Credit failed - roll the check-in rewards back to unclaimed.
    await unclaimRows("daily_streak_checkins", rows.map((r: any) => r.id), nativeDB)
    throw err
  }

  return { success: true, message: "Check-in reward claimed to your wallet", amountKobo: totalKobo }
}
