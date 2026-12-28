// src/services/blockedNumbers.ts
// Admin-managed blocklist of phone numbers. A blocked number cannot buy,
// spin or register a new account — even if no account exists yet, and even
// if the person signs up again later. Numbers are stored by their last 10
// digits so 08060645725, +2348060645725 and 2348060645725 are all the same.

import { d1Query } from "@/lib/d1"
import { randomUUID } from "crypto"

/** "08060645725" / "+234 806 064 5725" / "2348060645725" -> "8060645725". null if not a usable number. */
export function phoneKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const digits = raw.replace(/\D/g, "")
  if (digits.length < 10) return null
  return digits.slice(-10)
}

/** Fails OPEN (returns false) if the table does not exist yet or D1 errors. */
export async function isNumberBlocked(phone: unknown, nativeDB?: unknown): Promise<boolean> {
  const key = phoneKey(phone)
  if (!key) return false
  try {
    const r = await d1Query("SELECT 1 AS hit FROM blocked_numbers WHERE phone_key = ? LIMIT 1", [key], nativeDB)
    return ((r as any)?.results ?? []).length > 0
  } catch (err) {
    // Still fails open so a D1 hiccup doesn't stop every purchase, but it is
    // no longer silent: a missing blocked_numbers table shows up in the logs.
    console.error("[blockedNumbers] lookup failed - blocklist NOT enforced for this request:", err)
    return false
  }
}

export async function listBlockedNumbers() {
  const r = await d1Query(
    `SELECT b.phone_key, b.phone_display, b.reason, b.blocked_at, b.blocked_by,
            (SELECT full_name FROM users u WHERE substr(replace(u.phone,' ',''), -10) = b.phone_key LIMIT 1) AS user_name
       FROM blocked_numbers b ORDER BY b.blocked_at DESC LIMIT 500`,
    [],
  )
  return r.results ?? []
}

export async function blockNumber(rawPhone: string, reason: string, adminId: string): Promise<{ ok: true; key: string } | { ok: false; message: string }> {
  const key = phoneKey(rawPhone)
  if (!key) return { ok: false, message: "Enter a valid phone number, e.g. 08060645725" }
  const display = "0" + key
  await d1Query(
    `INSERT INTO blocked_numbers (phone_key, phone_display, reason, blocked_by) VALUES (?, ?, ?, ?)
     ON CONFLICT(phone_key) DO UPDATE SET reason = excluded.reason, blocked_by = excluded.blocked_by, blocked_at = datetime('now')`,
    [key, display, reason.trim().slice(0, 200) || null, adminId],
  )
  await d1Query(
    `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, after_json) VALUES (?, ?, 'number.block', 'blocked_numbers', ?, ?)`,
    [randomUUID(), adminId, key, JSON.stringify({ phone: display, reason: reason.trim() || null })],
  )
  return { ok: true, key }
}

export async function unblockNumber(rawPhone: string, adminId: string): Promise<boolean> {
  const key = phoneKey(rawPhone)
  if (!key) return false
  await d1Query("DELETE FROM blocked_numbers WHERE phone_key = ?", [key])
  await d1Query(
    `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id) VALUES (?, ?, 'number.unblock', 'blocked_numbers', ?)`,
    [randomUUID(), adminId, key],
  )
  return true
}
