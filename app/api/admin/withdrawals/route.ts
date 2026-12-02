// app/api/admin/withdrawals/route.ts
// Admin withdrawal queue — view pending/processed requests. Staff
// (moderator+) can view; approve/reject requires admin (money-moving
// action, not routine support work).
//
// Ambassador payouts flow through this same queue (no separate admin
// screen). Each row carries `is_ambassador_payout` so the UI can badge
// them: preferred signal is the source_type column when the deployed
// withdrawals table has it, with the ZPAMBWD- wallet ledger reference
// as the schema-independent fallback (see withdrawals.ts /
// migrations/2026-12-ambassadors.sql §8 for the two-schema story).

import { NextRequest, NextResponse } from "next/server"
import { requireStaff } from "@/lib/auth-server"
import { d1Query } from "@/lib/db"
import { getConfiguredPayoutMethod, getWithdrawalsColumns } from "@/src/services/withdrawals"

export async function GET(req: NextRequest) {
  const auth = await requireStaff(req)
  if (!auth.ok) return auth.error

  const status = req.nextUrl.searchParams.get("status") ?? "pending"

  // Cached single sqlite_master read; decides whether the SQL may
  // reference w.source_type at all (see migrations §8 for why it
  // might not exist on the deployed D1).
  const hasSourceType = (await getWithdrawalsColumns()).includes("source_type")

  const [withdrawalsResult, payoutMethod] = await Promise.all([
    d1Query(
      `SELECT w.*, u.full_name, u.email, u.phone${
        hasSourceType
          ? `,(w.source_type = 'ambassador_earnings' OR EXISTS (SELECT 1 FROM wallet_transactions wt WHERE wt.reference = 'ZPAMBWD-' || w.id)) AS is_ambassador_payout`
          : `,EXISTS (SELECT 1 FROM wallet_transactions wt WHERE wt.reference = 'ZPAMBWD-' || w.id) AS is_ambassador_payout`
      } FROM withdrawals w
       JOIN users u ON u.id = w.user_id
       WHERE w.status = ? ORDER BY w.created_at DESC`,
      [status],
    ),
    getConfiguredPayoutMethod(),
  ])

  return NextResponse.json({ withdrawals: withdrawalsResult.results ?? [], payoutMethod })
}
