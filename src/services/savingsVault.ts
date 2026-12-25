// src/services/savingsVault.ts
// RETENTION FEATURE; savings vaults ("lock ₦X for airtime").
//
// A vault is a user-created pot: money moves OUT of the main wallet into
// the vault (ledger debit type 'savings_lock') and back out on demand
// (ledger credit type 'savings_unlock'). The point is an EARMARK; money
// in a vault can't be frittered away on small impulse spends, it's set
// aside for the purchases the user is saving for, most of all airtime
// and data.
//
// MONEY RULES
//  - Locking and unlocking both require the transaction PIN (they move
//    real money, so they run through the same rate-limited PIN guard as
//    purchases).
//  - Unlocking is ALWAYS allowed, even before locked_until. The vault
//    is a habit feature, never a trap for user funds.
//  - Unlocked money is spend-only: 'savings_unlock' is deliberately NOT
//    part of REWARDS_POOL_CREDIT_TYPES in withdrawals.ts, so vaulted
//    money re-enters the wallet as spendable balance but not as a
//    withdrawable pool. That matches the vault's purpose ("save up for
//    purchases") and keeps the withdrawal pools from being used as a
//    round-trip laundering path.
//  - The vault balance is a stored column updated with guarded atomic
//    statements (balance = balance ± ?), the same pattern wallet.ts
//    uses; no read-modify-write races.
//
// REMOVING THIS FEATURE LATER: delete this file, the /api/savings
// routes, app/(dashboard)/savings, the two QUICK_LINKS/nav entries, the
// 'savings_lock'/'savings_unlock' wallet-type additions, and drop the
// savings_vaults table. Ledger rows of those types simply become
// historical labels.

import { d1Query } from "@/lib/d1"
import { randomUUID } from "crypto"
import { creditWallet, debitWallet } from "@/src/services/wallet"
import { checkPinWithLimit } from "@/src/services/pinGuard"

export interface SavingsVault {
  id: string
  name: string
  targetKobo: number
  balanceKobo: number
  lockedUntil: string | null
  createdAt: string
}

function toSafeInt(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function mapVault(r: any): SavingsVault {
  return {
    id: r.id,
    name: r.name,
    targetKobo: toSafeInt(r.target_kobo),
    balanceKobo: toSafeInt(r.balance_kobo),
    lockedUntil: r.locked_until ?? null,
    createdAt: r.created_at,
  }
}

export async function listVaults(userId: string, nativeDB?: any): Promise<SavingsVault[]> {
  const result = await d1Query(
    "SELECT * FROM savings_vaults WHERE user_id = ? AND is_active = 1 ORDER BY created_at DESC LIMIT 20",
    [userId],
    nativeDB,
  )
  return (result.results ?? []).map(mapVault)
}

export async function createVault(
  userId: string,
  params: { name: string; targetKobo?: number; lockedUntil?: string | null },
  nativeDB?: any,
): Promise<{ ok: boolean; message: string; id?: string }> {
  const name = String(params.name ?? "").trim().slice(0, 40)
  if (!name) return { ok: false, message: "Give the vault a name." }
  const targetKobo = Math.max(0, Math.round(Number(params.targetKobo ?? 0)) || 0)
  const count = await d1Query("SELECT COUNT(*) AS n FROM savings_vaults WHERE user_id = ? AND is_active = 1", [userId], nativeDB)
  if (Number(count.results?.[0]?.n ?? 0) >= 10) {
    return { ok: false, message: "You already have 10 vaults - unlock or empty one first." }
  }
  const id = randomUUID()
  await d1Query(
    "INSERT INTO savings_vaults (id, user_id, name, target_kobo, locked_until) VALUES (?, ?, ?, ?, ?)",
    [id, userId, name, targetKobo, params.lockedUntil?.trim() || null],
    nativeDB,
  )
  return { ok: true, message: "Vault created.", id }
}

export type VaultOpResult = { success: boolean; message: string; vaultBalanceKobo?: number; newWalletBalanceKobo?: number }

/** Verifies the transaction PIN once for both lock and unlock. */
async function verifyPin(userId: string, transactionPin: string, nativeDB?: any): Promise<{ ok: boolean; message?: string }> {
  const userResult = await d1Query("SELECT transaction_pin_hash FROM users WHERE id = ?", [userId], nativeDB)
  const hash = userResult.results?.[0]?.transaction_pin_hash
  if (!hash) return { ok: false, message: "Set a transaction PIN in Settings before using your vault." }
  const check = await checkPinWithLimit(userId, transactionPin, hash)
  if (!check.ok) return { ok: false, message: check.message }
  return { ok: true }
}

/** Moves money main wallet → vault. */
export async function lockFunds(
  userId: string,
  params: { vaultId: string; amountKobo: number; transactionPin: string },
  nativeDB?: any,
): Promise<VaultOpResult> {
  const amountKobo = Math.round(Number(params.amountKobo))
  if (!Number.isInteger(amountKobo) || amountKobo < 10000) {
    return { success: false, message: "Lock at least ₦100." }
  }
  const pin = await verifyPin(userId, params.transactionPin, nativeDB)
  if (!pin.ok) return { success: false, message: pin.message ?? "PIN check failed." }

  const vaultResult = await d1Query(
    "SELECT id FROM savings_vaults WHERE id = ? AND user_id = ? AND is_active = 1",
    [params.vaultId, userId],
    nativeDB,
  )
  if (!vaultResult.results?.[0]) return { success: false, message: "Vault not found." }

  const debit = await debitWallet(
    {
      userId,
      amountKobo,
      type: "savings_lock",
      reference: `ZPSVLOCK-${randomUUID()}`,
      metadata: { kind: "vault_lock", vaultId: params.vaultId },
    },
    nativeDB,
  )
  if (!debit.success) return { success: false, message: debit.message ?? "Not enough wallet balance to lock that amount." }

  // Atomic vault credit. If this fails, put the wallet money straight
  // back; never leave money in limbo between wallet and vault.
  let updated: { results?: any[] }
  try {
    updated = await d1Query(
      "UPDATE savings_vaults SET balance_kobo = balance_kobo + ?, updated_at = datetime('now') WHERE id = ? AND user_id = ? RETURNING balance_kobo",
      [amountKobo, params.vaultId, userId],
      nativeDB,
    )
  } catch (err) {
    await creditWallet(
      { userId, amountKobo, type: "savings_unlock", reference: `ZPSVRETRY-${randomUUID()}`, metadata: { kind: "vault_lock_rollback", vaultId: params.vaultId } },
      nativeDB,
    ).catch(() => undefined)
    throw err
  }

  // The UPDATE matched no row (vault deleted/deactivated mid-request, or a
  // race). Nothing was actually credited to the vault, so the wallet debit
  // must be rolled back; never report success while money is unaccounted
  // for.
  if (!updated.results?.[0]) {
    await creditWallet(
      { userId, amountKobo, type: "savings_unlock", reference: `ZPSVRETRY-${randomUUID()}`, metadata: { kind: "vault_lock_rollback", vaultId: params.vaultId } },
      nativeDB,
    ).catch(() => undefined)
    return { success: false, message: "Could not find that vault to lock money into. Your wallet has not been charged." }
  }

  const vaultBalanceKobo = toSafeInt(updated.results[0].balance_kobo)
  return { success: true, message: "Locked into your vault.", vaultBalanceKobo, newWalletBalanceKobo: debit.newBalanceKobo }
}

/** Moves money vault → main wallet. Always allowed (never trap funds). */
export async function unlockFunds(
  userId: string,
  params: { vaultId: string; amountKobo: number; transactionPin: string },
  nativeDB?: any,
): Promise<VaultOpResult> {
  const amountKobo = Math.round(Number(params.amountKobo))
  if (!Number.isInteger(amountKobo) || amountKobo < 10000) {
    return { success: false, message: "Unlock at least ₦100." }
  }
  const pin = await verifyPin(userId, params.transactionPin, nativeDB)
  if (!pin.ok) return { success: false, message: pin.message ?? "PIN check failed." }

  // Guarded atomic vault debit; the "do you have enough in the vault"
  // check and the subtraction happen inside one statement, so parallel
  // unlocks can never overdraw a vault.
  const updated = await d1Query(
    "UPDATE savings_vaults SET balance_kobo = balance_kobo - ?, updated_at = datetime('now') WHERE id = ? AND user_id = ? AND balance_kobo >= ? RETURNING balance_kobo",
    [amountKobo, params.vaultId, userId, amountKobo],
    nativeDB,
  )
  const vaultBalanceKobo = updated.results?.[0]?.balance_kobo
  if (vaultBalanceKobo === undefined) {
    return { success: false, message: "Not enough money in this vault for that amount." }
  }

  try {
    const credit = await creditWallet(
      {
        userId,
        amountKobo,
        type: "savings_unlock",
        reference: `ZPSVUNLOCK-${randomUUID()}`,
        metadata: { kind: "vault_unlock", vaultId: params.vaultId },
      },
      nativeDB,
    )
    return { success: true, message: "Moved back to your wallet.", vaultBalanceKobo: Number(vaultBalanceKobo), newWalletBalanceKobo: credit.newBalanceKobo }
  } catch (err) {
    // Credit failed; put the money back in the vault so nothing is lost.
    await d1Query(
      "UPDATE savings_vaults SET balance_kobo = balance_kobo + ? WHERE id = ? AND user_id = ?",
      [amountKobo, params.vaultId, userId],
      nativeDB,
    ).catch(() => undefined)
    throw err
  }
}

/** Deletes an EMPTY vault (refuses when money is still inside). */
export async function deleteVault(userId: string, vaultId: string, nativeDB?: any): Promise<VaultOpResult> {
  const result = await d1Query(
    "DELETE FROM savings_vaults WHERE id = ? AND user_id = ? AND balance_kobo = 0 RETURNING id",
    [vaultId, userId],
    nativeDB,
  )
  if ((result.results?.length ?? 0) === 0) {
    return { success: false, message: "Only an empty vault can be deleted. Unlock the money first." }
  }
  return { success: true, message: "Vault deleted." }
}
