-- =====================================================================
-- 2026-12 POOLS: Airtime-to-Cash wallet + Rewards wallet (+ per-pool
-- withdrawal settings). Companions to migrations/2026-12-ambassadors.sql.
--
-- Run ONCE against your D1 (safe to re-run: everything below is
-- IF NOT EXISTS or INSERT OR IGNORE):
--
--   wrangler d1 execute zamoraxpay-db --file=migrations/2026-12-pools.sql --remote
--
-- WHAT CHANGED PRODUCT-WISE
--   1. Airtime-to-Cash conversions now credit a DISTINCT 'a2c_credit'
--      ledger type instead of 'funding', so converted airtime is no
--      longer indistinguishable from a bank deposit and never counts
--      toward the funded-deposit withdrawal pool.
--   2. The A2C pool and the Rewards pool (claimed cashback + referral
--      bonus + daily check-in rewards) each get their own withdrawable
--      balance, their own withdrawal request flow (source_type
--      'a2c_earnings' / 'rewards_earnings' on the SAME withdrawals
--      table and admin queue), and their own admin settings below.
--   3. The funded-deposit pool now EXCLUDES every debit that belongs
--      to another pool (ambassador payout holds, A2C withdrawal holds,
--      A2C transfers to the main wallet, rewards withdrawal holds) so
--      no naira can be counted or debited in two pools at once.
--
-- WHY THE ROLLUP TABLE EXISTS (read before deleting anything)
--   Every pool balance is computed from wallet_transactions sums (see
--   the header of src/services/withdrawals.ts - no mutable balance
--   columns anywhere). The wallet_tx retention job deletes old ledger
--   rows after folding their totals into wallet_ledger_rollup, which
--   only tracks funding credits and total debits. Without the tables
--   below, archiving an old foreign-pool debit (e.g. an ambassador
--   payout hold or an A2C transfer) would silently DEFLATE the funded
--   pool, and archiving old a2c/cashback credits would silently
--   DEFLATE those pools. The job therefore folds each archived row's
--   pool-specific totals through pool_wallet_rollup_apply FIRST, using
--   the same atomic INSERT+TRIGGER + replay-safe PRIMARY KEY pattern
--   as wallet_rollup_apply (migrations/retention.sql). If this table
--   pair is missing, the wallet_tx job errors out and deletes nothing.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Pool rollup (one row per user, folded BEFORE wallet rows delete)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pool_wallet_rollup (
  user_id                   TEXT PRIMARY KEY,
  ambassador_debits_kobo    INTEGER NOT NULL DEFAULT 0,  -- archived completed debits of type 'ambassador_payout' (ZPAMBWD- holds)
  a2c_debits_kobo           INTEGER NOT NULL DEFAULT 0,  -- archived completed debits of type 'a2c_credit' (ZPA2CWD- withdrawal holds + ZPA2CXFER- transfers to main)
  rewards_debits_kobo       INTEGER NOT NULL DEFAULT 0,  -- archived completed debits of type 'rewards_withdrawal' (ZPRWWD- holds)
  funded_holds_kobo         INTEGER NOT NULL DEFAULT 0,  -- archived completed debits with reference prefix ZPWD- (funded withdrawal holds; foreign to the ambassador pool)
  a2c_credits_kobo          INTEGER NOT NULL DEFAULT 0,  -- archived completed credits of type 'a2c_credit' (conversions + rejection refunds)
  rewards_credits_kobo      INTEGER NOT NULL DEFAULT 0,  -- archived completed credits of types 'cashback'/'referral_bonus'/'daily_streak'/'rewards_withdrawal'
  rows_archived             INTEGER NOT NULL DEFAULT 0,
  updated_at                TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Atomic apply table + trigger, same discipline as wallet_rollup_apply:
-- one INSERT folds the totals and is replay-safe by reference PRIMARY
-- KEY, so a crash between fold and delete just retries next run.
CREATE TABLE IF NOT EXISTS pool_wallet_rollup_apply (
  reference                 TEXT PRIMARY KEY,
  user_id                   TEXT NOT NULL,
  ambassador_debits_kobo    INTEGER NOT NULL DEFAULT 0,
  a2c_debits_kobo           INTEGER NOT NULL DEFAULT 0,
  rewards_debits_kobo       INTEGER NOT NULL DEFAULT 0,
  funded_holds_kobo         INTEGER NOT NULL DEFAULT 0,
  a2c_credits_kobo          INTEGER NOT NULL DEFAULT 0,
  rewards_credits_kobo      INTEGER NOT NULL DEFAULT 0
);

CREATE TRIGGER IF NOT EXISTS trg_pool_wallet_rollup_apply
AFTER INSERT ON pool_wallet_rollup_apply
BEGIN
  INSERT INTO pool_wallet_rollup (user_id, ambassador_debits_kobo, a2c_debits_kobo, rewards_debits_kobo, funded_holds_kobo, a2c_credits_kobo, rewards_credits_kobo, rows_archived)
  VALUES (NEW.user_id, NEW.ambassador_debits_kobo, NEW.a2c_debits_kobo, NEW.rewards_debits_kobo, NEW.funded_holds_kobo, NEW.a2c_credits_kobo, NEW.rewards_credits_kobo, 1)
  ON CONFLICT(user_id) DO UPDATE SET
    ambassador_debits_kobo = ambassador_debits_kobo + NEW.ambassador_debits_kobo,
    a2c_debits_kobo        = a2c_debits_kobo        + NEW.a2c_debits_kobo,
    rewards_debits_kobo    = rewards_debits_kobo    + NEW.rewards_debits_kobo,
    funded_holds_kobo      = funded_holds_kobo      + NEW.funded_holds_kobo,
    a2c_credits_kobo       = a2c_credits_kobo       + NEW.a2c_credits_kobo,
    rewards_credits_kobo   = rewards_credits_kobo   + NEW.rewards_credits_kobo,
    rows_archived          = rows_archived          + 1,
    updated_at = datetime('now');
END;

-- ---------------------------------------------------------------------
-- 2. Per-pool withdrawal settings. Naming/shape follow the existing
--    withdrawal_min_amount_kobo / withdrawal_fee_kobo pair, which keeps
--    governing the ORIGINAL funded-deposit withdrawal only.
-- ---------------------------------------------------------------------
INSERT OR IGNORE INTO site_settings (key, label, description, value, value_type) VALUES
  ('a2c_withdrawal_min_amount_kobo', 'A2C Withdrawal: Minimum Amount', 'Minimum amount a user can withdraw from their Airtime-to-Cash balance, in kobo (e.g. 100000 = ₦1,000)', '100000', 'number'),
  ('a2c_withdrawal_fee_kobo', 'A2C Withdrawal: Flat Fee', 'Flat fee deducted from every Airtime-to-Cash withdrawal payout, in kobo', '5000', 'number'),
  ('rewards_withdrawal_min_amount_kobo', 'Rewards Withdrawal: Minimum Amount', 'Minimum amount a user can withdraw from their Rewards balance (claimed cashback + referral bonus + check-in rewards), in kobo (e.g. 50000 = ₦500)', '50000', 'number'),
  ('rewards_withdrawal_fee_kobo', 'Rewards Withdrawal: Flat Fee', 'Flat fee deducted from every Rewards withdrawal payout, in kobo', '5000', 'number');

-- ---------------------------------------------------------------------
-- 3. LIVE DATABASES BUILT FROM THE OLD FIRST withdrawals BLOCK (i.e.
--    without source_type): the runtime code detects the column and
--    never references it when missing, so this step is OPTIONAL. Run it
--    once so admin filtering/analytics can use the column directly:
--
--      wrangler d1 execute zamoraxpay-db --remote --command "SELECT sql FROM sqlite_master WHERE type='table' AND name='withdrawals';"
--      -- if the CREATE text has no source_type column:
--      wrangler d1 execute zamoraxpay-db --remote --command "ALTER TABLE withdrawals ADD COLUMN source_type TEXT;"
--
--    Fresh databases created from migrations/schema.sql already have
--    the column (the duplicate second block that carried it is gone).
-- ---------------------------------------------------------------------
