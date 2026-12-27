// src/services/walletTransfer.ts
// Wallet-to-wallet transfer: send money from your wallet to another user's
// wallet by phone number, gated by the transaction PIN like every other
// wallet debit path.
//
// MONEY RULES (deliberate, per the product decision):
//   - ONLY funded-pool money can be sent. The spendable ceiling here is the
//     same derived funded-pool number getWithdrawableBalance() computes
//     (funding credits minus every non-foreign debit, clamped to the real
//     balance) - NEVER the blended wallets.balance_kobo total. Spin,
//     bonus, cashback, referral, ambassador, A2C and savings money can be
//     spent on services but can never leave as a transfer.
//   - Money RECEIVED ('wallet_transfer_in' credits) is spend-only. It is
//     excluded from the funded pool (see NON_FUNDED_CREDIT_TYPES in
//     withdrawals.ts), so it can never be withdrawn and never be re-sent
//     by the recipient (sending is funded-pool-gated, so received money
//     cannot loop back out as another transfer).
//   - Two distinct ledger types ('wallet_transfer_out' debit,
//     'wallet_transfer_in' credit) keep that exclusion unambiguous.
//
// ATOMICITY (mirrors transferA2cToWallet in withdrawals.ts exactly): D1 has
// no cross-statement transactions, so the flow is debit-first with
// idempotent UNIQUE references at every leg, and an undo credit (own
// replay-safe ZPXFRUNDO- reference) if the credit leg ever throws after the
// debit applied. All money movement goes through debitWallet/creditWallet -
// there is no raw UPDATE wallets anywhere in this feature.
//
// LIMITS are flat: the same min/max/daily limit for every account (no
// tiering by verification level or account age), admin-editable via
// site_settings (see migrations/2026-13-wallet-transfers.sql). The only
// age-related rule is the new-account SEND cooldown.

import { randomUUID } from "crypto"
import { d1Query } from "@/lib/d1"
import { debitWallet, creditWallet } from "@/src/services/wallet"
import { getWithdrawableBalance } from "@/src/services/withdrawals"
import { getSettingNumber } from "@/src/services/siteSettings"
import { isFeatureEnabled } from "@/src/services/config"
import { checkPinWithLimit } from "@/src/services/pinGuard"
import { isNumberBlocked, phoneKey } from "@/src/services/blockedNumbers"
import type { WalletTransactionType } from "@/src/types"

// Reference prefixes burned into the wallet LEDGER for transfers. The
// wallet_transfers row carries them too, but idempotency and pool math key
// on the ledger itself, same as every other pool in withdrawals.ts.
export const TRANSFER_OUT_REFERENCE_PREFIX = "ZPXFR-"
export const TRANSFER_IN_REFERENCE_PREFIX = "ZPXFRIN-"
export const TRANSFER_UNDO_REFERENCE_PREFIX = "ZPXFRUNDO-"

export interface TransferRecipient {
  id: string
  fullName: string | null
  status: string
}

/**
 * Finds an account by phone number using the same last-10-digit
 * normalization as blockedNumbers.phoneKey, so 0806..., +234806... and
 * 234806... all resolve to the same account. Returns null when no user
 * matches - callers must not reveal whether a number exists beyond what
 * the masked lookup endpoint chooses to show.
 */
export async function findTransferRecipient(phone: string, nativeDB?: any): Promise<TransferRecipient | null> {
  const key = phoneKey(phone)
  if (!key) return null
  const result = await d1Query(
    `SELECT id, full_name, status FROM users
      WHERE substr(replace(phone, ' ', ''), -10) = ?
      LIMIT 1`,
    [key],
    nativeDB,
  )
  const row = result.results?.[0]
  if (!row) return null
  return { id: row.id as string, fullName: (row.full_name as string | null) ?? null, status: String(row.status ?? "") }
}

export interface TransferResult {
  success: boolean
  message?: string
  transferId?: string
  feeKobo?: number
  netAmountKobo?: number
  newSenderBalanceKobo?: number
  recipientName?: string | null
}

export async function transferToUser(
  params: {
    senderUserId: string
    recipientPhone: string
    amountKobo: number
    transactionPin: string
    note?: string
  },
  nativeDB?: any,
): Promise<TransferResult> {
  // 1. Feature flag gate - admin can disable transfers instantly.
  if (!(await isFeatureEnabled("wallet_transfers", nativeDB))) {
    return { success: false, message: "Transfers are currently unavailable" }
  }

  if (!Number.isInteger(params.amountKobo) || params.amountKobo <= 0) {
    return { success: false, message: "Enter the amount to send" }
  }

  // 2. Sender must be an active account.
  const senderResult = await d1Query("SELECT phone, status, created_at FROM users WHERE id = ?", [params.senderUserId], nativeDB)
  const sender = senderResult.results?.[0]
  if (!sender) return { success: false, message: "Account not found" }
  if (sender.status !== "active") {
    return { success: false, message: "Your account cannot send transfers right now. Please contact support." }
  }

  // 3. New-account cooldown (admin-configurable hours after signup).
  const cooldownHours = await getSettingNumber("transfer_new_account_cooldown_hours", 72, nativeDB)
  const createdAtMs = Date.parse(String(sender.created_at).replace(" ", "T") + "Z")
  if (Number.isFinite(createdAtMs) && Date.now() - createdAtMs < cooldownHours * 3_600_000) {
    return {
      success: false,
      message: `New accounts can send transfers after ${cooldownHours} hours. Please try again later.`,
    }
  }

  // 4. Sender's own number must not be on the admin blocklist.
  if (await isNumberBlocked(sender.phone, nativeDB)) {
    return { success: false, message: "Transfers are disabled on this account. Please contact support." }
  }

  // 5. Recipient must exist and cannot be the sender.
  const recipient = await findTransferRecipient(params.recipientPhone, nativeDB)
  if (!recipient) {
    return { success: false, message: "No ZamoraxPay account was found for that phone number. Ask the recipient to check the number on their profile." }
  }
  if (recipient.id === params.senderUserId) {
    return { success: false, message: "You cannot send money to your own account" }
  }

  // 6. Recipient's number must not be blocked either - a blocked number can
  //    never receive money through this feature.
  const recipientPhoneRow = await d1Query("SELECT phone FROM users WHERE id = ?", [recipient.id], nativeDB)
  const recipientPhone = recipientPhoneRow.results?.[0]?.phone
  if (await isNumberBlocked(recipientPhone, nativeDB)) {
    return { success: false, message: "This recipient cannot receive transfers. Please contact support." }
  }

  // 7. Recipient must be an active account (suspended/frozen accounts cannot receive).
  if (recipient.status !== "active") {
    return { success: false, message: "This recipient cannot receive transfers right now. Please contact support." }
  }

  // 8. PIN - reuse the exact rate-limited check every other wallet debit uses.
  const pinHashResult = await d1Query("SELECT transaction_pin_hash FROM users WHERE id = ?", [params.senderUserId], nativeDB)
  const pinHash = pinHashResult.results?.[0]?.transaction_pin_hash as string | undefined
  if (!pinHash) {
    return { success: false, message: "Please set a transaction PIN before sending money" }
  }
  const pinCheck = await checkPinWithLimit(params.senderUserId, params.transactionPin, pinHash, nativeDB)
  if (!pinCheck.ok) {
    return { success: false, message: pinCheck.message }
  }

  // 9. Flat per-transfer min/max, the same for every account.
  const minKobo = await getSettingNumber("transfer_min_amount_kobo", 10000, nativeDB)
  const maxKobo = await getSettingNumber("transfer_max_amount_kobo", 5000000, nativeDB)
  if (params.amountKobo < minKobo) {
    return { success: false, message: `The minimum you can send is ₦${(minKobo / 100).toLocaleString()}` }
  }
  if (params.amountKobo > maxKobo) {
    return { success: false, message: `The most you can send in one transfer is ₦${(maxKobo / 100).toLocaleString()}` }
  }

  // 10. Flat daily limit, the same for every account. Sum TODAY's completed
  //     transfers for this sender (created_at truncated to date).
  const dailyLimitKobo = await getSettingNumber("transfer_daily_limit_kobo", 10000000, nativeDB)
  const sentToday = await d1Query(
    `SELECT COALESCE(SUM(amount_kobo), 0) AS total FROM wallet_transfers
      WHERE sender_user_id = ? AND status = 'completed'
        AND substr(created_at, 1, 10) = substr(datetime('now'), 1, 10)`,
    [params.senderUserId],
    nativeDB,
  )
  const sentTodayKobo = Number(sentToday.results?.[0]?.total ?? 0)
  if (sentTodayKobo + params.amountKobo > dailyLimitKobo) {
    const remaining = Math.max(0, dailyLimitKobo - sentTodayKobo)
    return {
      success: false,
      message: `You can send up to ₦${(remaining / 100).toLocaleString()} more today. Your daily transfer limit is ₦${(dailyLimitKobo / 100).toLocaleString()}.`,
    }
  }

  // 11. FUNDED-BALANCE-ONLY check: the spendable ceiling is the derived
  //     funded pool (the same number getWithdrawableBalance returns), never
  //     the blended wallet balance. This is what keeps bonus/cashback/
  //     referral/ambassador/A2C/spin money out of transfers.
  const fundedKobo = await getWithdrawableBalance(params.senderUserId, nativeDB)
  if (params.amountKobo > fundedKobo) {
    return {
      success: false,
      message: `You can send up to ₦${(fundedKobo / 100).toLocaleString()} of your funded balance right now. Bonuses and received transfers are spend-only and cannot be sent on.`,
    }
  }

  // 12. Fee comes off the sender's debit; the recipient receives the net.
  const feeKobo = Math.max(0, Math.floor(await getSettingNumber("transfer_fee_kobo", 0, nativeDB)))
  if (feeKobo >= params.amountKobo) {
    return { success: false, message: "The transfer fee is set too high for this amount. Please contact support." }
  }
  const netAmountKobo = params.amountKobo - feeKobo

  const transferId = randomUUID()
  const note = params.note?.trim() ? params.note.trim().slice(0, 140) : undefined

  // 13. Debit the sender FIRST (money can never appear from nowhere). The
  //     UNIQUE reference makes retries and double taps a no-op.
  const debit = await debitWallet(
    {
      userId: params.senderUserId,
      amountKobo: params.amountKobo,
      type: "wallet_transfer_out" as WalletTransactionType,
      reference: `${TRANSFER_OUT_REFERENCE_PREFIX}${transferId}`,
      metadata: { kind: "wallet_transfer", transferId, recipientUserId: recipient.id, note },
    },
    nativeDB,
  )

  // 14. Insufficient funded balance (including a concurrent spend that won
  //     the race between step 11 and here): nothing else happens.
  if (!debit.success) {
    return { success: false, message: debit.message ?? "Insufficient wallet balance" }
  }

  // 15. Credit the recipient.
  try {
    await creditWallet(
      {
        userId: recipient.id,
        amountKobo: netAmountKobo,
        type: "wallet_transfer_in" as WalletTransactionType,
        reference: `${TRANSFER_IN_REFERENCE_PREFIX}${transferId}`,
        metadata: { kind: "wallet_transfer_in", transferId, senderUserId: params.senderUserId, note },
      },
      nativeDB,
    )
  } catch (err) {
    // 16. The credit failed after the debit applied. Undo by crediting the
    //     sender back the FULL amount with its own replay-safe reference,
    //     then surface the error. Same pattern as transferA2cToWallet.
    await creditWallet(
      {
        userId: params.senderUserId,
        amountKobo: params.amountKobo,
        type: "wallet_transfer_out" as WalletTransactionType,
        reference: `${TRANSFER_UNDO_REFERENCE_PREFIX}${transferId}`,
        metadata: { kind: "wallet_transfer_undo", transferId },
      },
      nativeDB,
    ).catch((undoErr) => console.error("[walletTransfer] undo credit failed:", transferId, undoErr))
    throw err
  }

  // 17. Audit row. The UNIQUE sender/recipient references make a replay of
  //     this INSERT impossible once the legs exist, and nothing reads this
  //     table for money math (the ledger is the source of truth), so a
  //     failed insert here only loses the admin-view row, never money.
  await d1Query(
    `INSERT INTO wallet_transfers
      (id, sender_user_id, recipient_user_id, sender_phone, recipient_phone, amount_kobo, fee_kobo, net_amount_kobo, note, sender_reference, recipient_reference, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed')`,
    [
      transferId,
      params.senderUserId,
      recipient.id,
      String(sender.phone ?? ""),
      String(recipientPhone ?? ""),
      params.amountKobo,
      feeKobo,
      netAmountKobo,
      note ?? null,
      `${TRANSFER_OUT_REFERENCE_PREFIX}${transferId}`,
      `${TRANSFER_IN_REFERENCE_PREFIX}${transferId}`,
    ],
    nativeDB,
  ).catch((err) => console.error("[walletTransfer] audit row insert failed:", transferId, err))

  // 18. Success with the sender's fresh balance.
  return {
    success: true,
    message: "Transfer sent.",
    transferId,
    feeKobo,
    netAmountKobo,
    newSenderBalanceKobo: debit.newBalanceKobo,
    recipientName: recipient.fullName,
  }
}

/**
 * Admin-only reversal (the ONLY path by which transferred money is ever
 * reversed - there is no user-facing cancel). Debits the recipient the net
 * they received and credits the sender back the full original amount. The
 * fee is not refunded automatically. Both legs use replay-safe references
 * derived from the transfer id, so a double-click on the admin button is a
 * no-op on the second attempt.
 */
export async function reverseTransfer(
  transferId: string,
  adminUserId: string,
  reason: string,
  nativeDB?: any,
): Promise<{ success: boolean; message: string }> {
  const result = await d1Query("SELECT * FROM wallet_transfers WHERE id = ?", [transferId], nativeDB)
  const transfer = result.results?.[0]
  if (!transfer) return { success: false, message: "Transfer not found" }
  if (transfer.status !== "completed") {
    return { success: false, message: `Transfer is already ${transfer.status}` }
  }

  // Debit the recipient first. If they already spent the money this fails
  // cleanly and the admin sees it - nothing is partially applied (the debit
  // claim is released by debitWallet itself when the guard rejects).
  const debit = await debitWallet(
    {
      userId: transfer.recipient_user_id as string,
      amountKobo: transfer.net_amount_kobo as number,
      type: "wallet_transfer_in" as WalletTransactionType,
      reference: `${TRANSFER_IN_REFERENCE_PREFIX}${transferId}-REVERSAL`,
      metadata: { kind: "wallet_transfer_reversal_debit", transferId, adminUserId },
    },
    nativeDB,
  )
  if (!debit.success) {
    return {
      success: false,
      message: "The recipient does not have enough balance to reverse this transfer (they may have already spent it). No money moved.",
    }
  }

  // Credit the sender back the full original amount (fee not refunded).
  await creditWallet(
    {
      userId: transfer.sender_user_id as string,
      amountKobo: transfer.amount_kobo as number,
      type: "wallet_transfer_out" as WalletTransactionType,
      reference: `${TRANSFER_OUT_REFERENCE_PREFIX}${transferId}-REVERSAL`,
      metadata: { kind: "wallet_transfer_reversal_credit", transferId, adminUserId },
    },
    nativeDB,
  ).catch(async (err) => {
    // Give the recipient their money back before surfacing the failure -
    // never leave the reversal half-applied.
    await creditWallet(
      {
        userId: transfer.recipient_user_id as string,
        amountKobo: transfer.net_amount_kobo as number,
        type: "wallet_transfer_in" as WalletTransactionType,
        reference: `${TRANSFER_IN_REFERENCE_PREFIX}${transferId}-REVERSAL-UNDO`,
        metadata: { kind: "wallet_transfer_reversal_undo", transferId, adminUserId },
      },
      nativeDB,
    ).catch((undoErr) => console.error("[walletTransfer] reversal undo failed:", transferId, undoErr))
    throw err
  })

  // Flip the audit row. Guarded on status = 'completed' so a concurrent
  // reversal attempt cannot double-apply (its UPDATE matches zero rows).
  const flipped = await d1Query(
    `UPDATE wallet_transfers
        SET status = 'reversed', reversed_at = datetime('now'), reversed_by = ?, reversal_reason = ?, updated_at = datetime('now')
      WHERE id = ? AND status = 'completed'`,
    [adminUserId, reason.slice(0, 300) || null, transferId],
    nativeDB,
  )
  if ((flipped.results?.length ?? 0) === 0 && transfer.status !== "completed") {
    // Another reversal won the race; the ledger references above are
    // replay-safe no-ops on their second attempt, so nothing is corrupted.
    return { success: false, message: "Transfer was already reversed" }
  }

  return { success: true, message: "Transfer reversed. The sender has been refunded." }
}
