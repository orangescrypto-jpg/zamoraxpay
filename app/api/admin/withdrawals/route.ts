// app/api/admin/withdrawals/route.ts
// Admin withdrawal queue - the ONE shared review queue for every money
// pool: funded-deposit refunds, ambassador payouts, Airtime-to-Cash
// withdrawals, and rewards withdrawals. Staff (moderator+) can view;
// approve/reject requires admin (money-moving action, not routine
// support work).
//
// Each row carries a computed `source` label so the UI can badge and
// filter by pool at a glance: the source_type column when the deployed
// withdrawals table has it, with the ZPAMBWD-/ZPA2CWD-/ZPRWWD- wallet
// ledger reference prefixes as the schema-independent fallback (see
// withdrawals.ts / migrations/2026-12-ambassadors.sql §8 for the
// two-schema story). `?source=` filters to one pool ('all' lists every
// source).

import { NextRequest, NextResponse } from "next/server"
import { requireStaff } from "@/lib/auth-server"
import { d1Query } from "@/lib/db"
import { getConfiguredPayoutMethod, getWithdrawalsColumns, withdrawalSourceSql } from "@/src/services/withdrawals"

export async function GET(req: NextRequest) {
  const auth = await requireStaff(req)
  if (!auth.ok) return auth.error

  const status = req.nextUrl.searchParams.get("status") ?? "pending"
  const source = req.nextUrl.searchParams.get("source") ?? "all"

  // Cached single sqlite_master read; decides whether the SQL may
  // reference w.source_type at all (see migrations §8 for why it
  // might not exist on the deployed D1).
  const hasSourceType = (await getWithdrawalsColumns()).includes("source_type")
  const sourceExpr = withdrawalSourceSql("w", hasSourceType)

  const withdrawalsResult = await d1Query(
    `SELECT w.*, u.full_name, u.email, u.phone, ${sourceExpr} AS source
       FROM withdrawals w
       JOIN users u ON u.id = w.user_id
      WHERE w.status = ?${source !== "all" ? ` AND ${sourceExpr} = ?` : ""}
      ORDER BY w.created_at DESC`,
    source !== "all" ? [status, source] : [status],
  )

  const payoutMethod = await getConfiguredPayoutMethod()

  return NextResponse.json({ withdrawals: withdrawalsResult.results ?? [], payoutMethod })
}
