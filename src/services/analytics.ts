// src/services/analytics.ts
// Service abstraction layer — admin dashboard analytics.
// Aggregates computed in SQL (not by pulling full lists into the
// browser and reducing them client-side), so this stays fast and
// accurate as the user/order tables grow.

import { d1Query } from "@/lib/d1"
import { getWithdrawalsColumns, withdrawalSourceSql } from "@/src/services/withdrawals"

export interface DashboardOverview {
  totalUsers: number
  activeUsers: number
  suspendedUsers: number
  resellerUsers: number
  totalWalletBalanceKobo: number
  totalOrders: number
  successfulOrders: number
  failedOrders: number
  pendingOrders: number
  successfulVolumeKobo: number
  ordersToday: number
  volumeTodayKobo: number
  newUsersToday: number
  newUsersThisWeek: number
  openFraudFlags: number
  // Pending withdrawal requests per pool (the one shared withdrawals
  // queue): count + total requested amount, so the admin dashboard can
  // show A2C and rewards cash-out load next to the funded refunds.
  pendingWithdrawalFundedKobo: number
  pendingWithdrawalFundedCount: number
  pendingWithdrawalAmbassadorKobo: number
  pendingWithdrawalAmbassadorCount: number
  pendingWithdrawalA2cKobo: number
  pendingWithdrawalA2cCount: number
  pendingWithdrawalRewardsKobo: number
  pendingWithdrawalRewardsCount: number
}

export interface ServiceBreakdown {
  serviceType: string
  orderCount: number
  successCount: number
  volumeKobo: number
}

export interface DailyVolumePoint {
  date: string
  orderCount: number
  volumeKobo: number
}

export interface ProviderPerformance {
  providerKey: string
  fulfilledCount: number
}

export async function getDashboardOverview(nativeDB?: any): Promise<DashboardOverview> {
  // Cached per-isolate sqlite_master read; decides whether the pending
  // withdrawals query may reference w.source_type at all.
  const hasWithdrawalSourceType = (await getWithdrawalsColumns(nativeDB)).includes("source_type")
  const [
    userCounts,
    walletTotal,
    orderCounts,
    volumeTotal,
    todayOrders,
    todayVolume,
    newUsersToday,
    newUsersWeek,
    openFraud,
    pendingWithdrawals,
  ] = await Promise.all([
    d1Query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
         SUM(CASE WHEN status IN ('suspended','frozen') THEN 1 ELSE 0 END) AS suspended,
         SUM(CASE WHEN tier = 'reseller' THEN 1 ELSE 0 END) AS resellers
       FROM users`,
      [],
      nativeDB,
    ),
    d1Query(`SELECT COALESCE(SUM(balance_kobo), 0) AS total FROM wallets`, [], nativeDB),
    d1Query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending
       FROM vtu_orders_all`,
      [],
      nativeDB,
    ),
    d1Query(
      `SELECT COALESCE(SUM(amount_kobo), 0) AS total FROM vtu_orders_all WHERE status = 'success'`,
      [],
      nativeDB,
    ),
    d1Query(
      `SELECT COUNT(*) AS count FROM vtu_orders WHERE date(created_at) = date('now')`,
      [],
      nativeDB,
    ),
    d1Query(
      `SELECT COALESCE(SUM(amount_kobo), 0) AS total FROM vtu_orders WHERE status = 'success' AND date(created_at) = date('now')`,
      [],
      nativeDB,
    ),
    d1Query(`SELECT COUNT(*) AS count FROM users WHERE date(created_at) = date('now')`, [], nativeDB),
    d1Query(`SELECT COUNT(*) AS count FROM users WHERE created_at >= datetime('now', '-7 days')`, [], nativeDB),
    d1Query(`SELECT COUNT(*) AS count FROM fraud_flags WHERE status = 'open'`, [], nativeDB),
    // Pending withdrawal requests grouped by pool. The source
    // expression is the same schema-aware CASE the admin queue uses
    // (source_type column when present, ZPAMBWD-/ZPA2CWD-/ZPRWWD-
    // ledger prefixes otherwise), so the tiles always agree with what
    // the queue shows. Pending rows are a small set; the EXISTS checks
    // stay cheap.
    d1Query(
      `SELECT ${withdrawalSourceSql("w", hasWithdrawalSourceType)} AS src,
              COUNT(*) AS n,
              COALESCE(SUM(amount_kobo), 0) AS total
         FROM withdrawals w
        WHERE w.status = 'pending'
        GROUP BY src`,
      [],
      nativeDB,
    ),
  ])

  const u = userCounts.results?.[0] ?? {}
  const o = orderCounts.results?.[0] ?? {}

  // Pending withdrawals grouped by pool ('ambassador_earnings' |
  // 'a2c_earnings' | 'rewards_earnings' | 'funded'); rows default to
  // funded when a pool has nothing pending.
  const pendingBySource: Record<string, { n: number; total: number }> = {}
  for (const row of pendingWithdrawals.results ?? []) {
    pendingBySource[row.src] = { n: Number(row.n) || 0, total: Number(row.total) || 0 }
  }
  const funded = pendingBySource.funded ?? { n: 0, total: 0 }
  const ambassador = pendingBySource.ambassador_earnings ?? { n: 0, total: 0 }
  const a2c = pendingBySource.a2c_earnings ?? { n: 0, total: 0 }
  const rewards = pendingBySource.rewards_earnings ?? { n: 0, total: 0 }

  return {
    totalUsers: u.total ?? 0,
    activeUsers: u.active ?? 0,
    suspendedUsers: u.suspended ?? 0,
    resellerUsers: u.resellers ?? 0,
    totalWalletBalanceKobo: walletTotal.results?.[0]?.total ?? 0,
    totalOrders: o.total ?? 0,
    successfulOrders: o.success ?? 0,
    failedOrders: o.failed ?? 0,
    pendingOrders: o.pending ?? 0,
    successfulVolumeKobo: volumeTotal.results?.[0]?.total ?? 0,
    ordersToday: todayOrders.results?.[0]?.count ?? 0,
    volumeTodayKobo: todayVolume.results?.[0]?.total ?? 0,
    newUsersToday: newUsersToday.results?.[0]?.count ?? 0,
    newUsersThisWeek: newUsersWeek.results?.[0]?.count ?? 0,
    openFraudFlags: openFraud.results?.[0]?.count ?? 0,
    pendingWithdrawalFundedKobo: funded.total,
    pendingWithdrawalFundedCount: funded.n,
    pendingWithdrawalAmbassadorKobo: ambassador.total,
    pendingWithdrawalAmbassadorCount: ambassador.n,
    pendingWithdrawalA2cKobo: a2c.total,
    pendingWithdrawalA2cCount: a2c.n,
    pendingWithdrawalRewardsKobo: rewards.total,
    pendingWithdrawalRewardsCount: rewards.n,
  }
}

export async function getServiceBreakdown(nativeDB?: any): Promise<ServiceBreakdown[]> {
  const result = await d1Query(
    `SELECT
       service_type,
       COUNT(*) AS order_count,
       SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success_count,
       COALESCE(SUM(CASE WHEN status = 'success' THEN amount_kobo ELSE 0 END), 0) AS volume_kobo
     FROM vtu_orders_all
     GROUP BY service_type
     ORDER BY volume_kobo DESC`,
    [],
    nativeDB,
  )
  return (result.results ?? []).map((r: any) => ({
    serviceType: r.service_type,
    orderCount: r.order_count,
    successCount: r.success_count,
    volumeKobo: r.volume_kobo,
  }))
}

export async function getDailyVolume(days = 14, nativeDB?: any): Promise<DailyVolumePoint[]> {
  const result = await d1Query(
    `SELECT
       date(created_at) AS date,
       COUNT(*) AS order_count,
       COALESCE(SUM(CASE WHEN status = 'success' THEN amount_kobo ELSE 0 END), 0) AS volume_kobo
     FROM vtu_orders
     WHERE created_at >= datetime('now', '-' || ? || ' days')
     GROUP BY date(created_at)
     ORDER BY date ASC`,
    [days],
    nativeDB,
  )
  return (result.results ?? []).map((r: any) => ({
    date: r.date,
    orderCount: r.order_count,
    volumeKobo: r.volume_kobo,
  }))
}

export async function getProviderPerformance(nativeDB?: any): Promise<ProviderPerformance[]> {
  const result = await d1Query(
    `SELECT provider_used AS provider_key, COUNT(*) AS fulfilled_count
     FROM vtu_orders_all
     WHERE status = 'success' AND provider_used IS NOT NULL
     GROUP BY provider_used
     ORDER BY fulfilled_count DESC`,
    [],
    nativeDB,
  )
  return (result.results ?? []).map((r: any) => ({
    providerKey: r.provider_key,
    fulfilledCount: r.fulfilled_count,
  }))
}
