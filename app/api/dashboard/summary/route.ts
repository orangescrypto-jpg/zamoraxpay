// app/api/dashboard/summary/route.ts
import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { d1Query } from "@/lib/d1"
import { getOrderHistory, getWalletTransactionHistory } from "@/src/services/vtuOrders"
import { getStreakStatus } from "@/src/services/dailyStreak"
import { getCombinedPoolBalances } from "@/src/services/withdrawals"

// One authenticated dashboard read replaces three separate API requests.
// The underlying D1 reads still run in parallel, but the browser only
// creates one Worker/function invocation for the dashboard summary.
//
// Quick-buy is NOT computed here any more: it is built client-side from
// each device's local purchase log (lib/quickBuyStore.ts), so it is
// per-device and no longer costs a query on every dashboard load.
export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const [walletResult, orders, walletTransactions, streak, poolBalances] = await Promise.all([
    // Balance and cashback live on the same row; one read is enough.
    d1Query("SELECT balance_kobo, cashback_kobo FROM wallets WHERE user_id = ?", [auth.uid]),
    // The dashboard renders only the five newest feed items. Five from each
    // source is sufficient to compute the newest five after merging, while
    // keeping the full history endpoint unchanged.
    getOrderHistory(auth.uid, 5),
    getWalletTransactionHistory(auth.uid, 5),
    getStreakStatus(auth.uid),
    // Funded + A2C + Rewards pool balances from ONE batched ledger pass
    // (a single GROUP BY over wallet_transactions plus both retention
    // rollups), not three separate pool computations each re-scanning
    // the ledger on every dashboard view. See getCombinedPoolBalances.
    getCombinedPoolBalances(auth.uid),
  ])

  const wallet = walletResult.results?.[0] as { balance_kobo?: number; cashback_kobo?: number } | undefined

  return NextResponse.json({
    balanceKobo: Number(wallet?.balance_kobo ?? 0),
    cashbackKobo: Number(wallet?.cashback_kobo ?? 0),
    a2cBalanceKobo: poolBalances.a2cKobo,
    rewardsBalanceKobo: poolBalances.rewardsKobo,
    orders,
    walletTransactions,
    streak,
  })
}
