-- =====================================================================
-- AMBASSADOR PROGRAM (v1) — migrations/2026-12-ambassadors.sql
--
-- Run ONCE against your D1 (safe to re-run: every statement is
-- IF NOT EXISTS or INSERT OR IGNORE):
--
--   wrangler d1 execute zamoraxpay --file=migrations/2026-12-ambassadors.sql --remote
--
-- ADDITIVE on top of the existing flat-bonus referrals system: every
-- user keeps their referral_code and the flat first-purchase bonus.
-- "Ambassador" is an approved, elevated tier a user applies for, which
-- unlocks (a) ongoing % commission on their referred users' purchases,
-- (b) monthly volume tier bonuses, and (c) the ability to withdraw
-- those specific earnings as real cash. Plain referral bonus stays
-- spend-only per the funding-only rule in withdrawals.ts.
--
-- ⚠️ PREFLIGHT — the `withdrawals` table (read before running §8):
-- migrations/schema.sql historically contained TWO
-- `CREATE TABLE IF NOT EXISTS withdrawals` blocks with DIFFERENT
-- columns (only the first takes effect on a fresh SQLite DB, but the
-- live deployed D1 may have been built from either). Before relying on
-- the optional ALTER in §8, check the REAL deployed columns:
--
--   wrangler d1 execute zamoraxpay --remote --command "PRAGMA table_info(withdrawals);"
--
-- Evidence from the code (not a guess): requestWithdrawal() INSERTs
-- and markWithdrawalPaidManually() UPDATEs use block 1's columns
-- (matched_funding_source_id, processed_by, processed_at, payout_method,
-- proof_url) and block 2 has source_type NOT NULL with no default, so
-- every existing withdrawal INSERT would already be failing on a
-- block-2 database. The live D1 is therefore almost certainly block 1
-- (NO source_type column). Nothing below depends on that being true:
-- the ambassador service tags payouts via the wallet ledger reference
-- prefix ZPAMBWD- (works on EITHER schema) and writes source_type only
-- when the column is detected at runtime.
-- =====================================================================


-- ---------------------------------------------------------------------
-- 1. ambassadors — one row per user who applied, ever (user_id UNIQUE).
--    status: pending -> approved | rejected, approved <-> suspended.
--    A rejected applicant can ALWAYS re-apply: applyForAmbassador()
--    overwrites the row back to 'pending' with the fresh answers.
--    The retention job eventually deletes old rejected rows, after
--    which re-applying is a fresh INSERT. Same result either way.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ambassadors (
  id                        TEXT PRIMARY KEY,
  user_id                   TEXT NOT NULL UNIQUE REFERENCES users(id),
  status                    TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'approved' | 'rejected' | 'suspended'
  application               TEXT NOT NULL,        -- JSON blob of all form answers
  rejection_reason          TEXT,
  flat_bonus_kobo_override  INTEGER,               -- NULL = use platform default
  commission_pct_override   REAL,                  -- NULL = use platform default; e.g. 2.5 = 2.5%
  can_withdraw              INTEGER NOT NULL DEFAULT 1,
  reviewed_by               TEXT,                  -- admin_users.id
  reviewed_at               TEXT,
  created_at                TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at                TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ambassadors_status ON ambassadors(status);


-- ---------------------------------------------------------------------
-- 2. ambassador_commissions — one row per commission award (per
--    referred-user purchase that qualified). pct_applied snapshots the
--    rate actually used at award time, so later rate changes never
--    rewrite history. id is DETERMINISTIC ("amc-<orderId>") so a
--    replayed purchase/reconcile path can never insert a duplicate:
--    the PRIMARY KEY rejects it, exactly like wallet_transactions'
--    UNIQUE(reference) idempotency.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ambassador_commissions (
  id                    TEXT PRIMARY KEY,
  ambassador_user_id    TEXT NOT NULL REFERENCES users(id),
  referred_user_id      TEXT NOT NULL REFERENCES users(id),
  order_id              TEXT NOT NULL,
  amount_kobo           INTEGER NOT NULL,
  pct_applied           REAL NOT NULL,             -- rate actually used, snapshotted at award time
  credited              INTEGER NOT NULL DEFAULT 0,
  credited_at           TEXT,
  created_at            TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ambassador_commissions_user ON ambassador_commissions(ambassador_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_ambassador_commissions_referred ON ambassador_commissions(referred_user_id, order_id);


-- ---------------------------------------------------------------------
-- 3. ambassador_tiers — admin-managed monthly volume tiers
--    (e.g. "Bronze": 5 qualifying referrals in a month -> bonus).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ambassador_tiers (
  id                        TEXT PRIMARY KEY,
  label                     TEXT NOT NULL,          -- e.g. "Bronze", "Silver", "Gold"
  min_referrals_per_month   INTEGER NOT NULL,
  bonus_kobo                INTEGER NOT NULL,
  is_enabled                INTEGER NOT NULL DEFAULT 1,
  created_at                TEXT NOT NULL DEFAULT (datetime('now'))
);


-- ---------------------------------------------------------------------
-- 4. ambassador_tier_payouts — one row per tier actually paid out per
--    ambassador per month. UNIQUE(...) is the idempotency guard: a
--    retried/re-run payout job can never double-pay the same tier for
--    the same month. The retention job NEVER deletes the current
--    month's rows for exactly this reason.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ambassador_tier_payouts (
  id                    TEXT PRIMARY KEY,
  ambassador_user_id    TEXT NOT NULL REFERENCES users(id),
  tier_id               TEXT NOT NULL REFERENCES ambassador_tiers(id),
  period                TEXT NOT NULL,              -- 'YYYY-MM'
  bonus_kobo            INTEGER NOT NULL,
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(ambassador_user_id, tier_id, period)        -- idempotency: one payout per tier per ambassador per month
);

CREATE INDEX IF NOT EXISTS idx_ambassador_tier_payouts_user ON ambassador_tier_payouts(ambassador_user_id, period);


-- ---------------------------------------------------------------------
-- 5. Ambassador earnings rollup (lifetime display) — same pattern as
--    wallet_ledger_rollup / wallet_rollup_apply in retention.sql. When
--    the retention job deletes old CREDITED ambassador_commissions
--    rows, their totals are folded in here FIRST so dashboard lifetime
--    earnings never silently shrink. The apply table + trigger make the
--    fold+record ONE atomic statement (D1 has no transactions); the
--    PRIMARY KEY on reference makes a replay fail instead of double
--    counting. Keyed by the commission row id.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ambassador_commission_rollup (
  user_id                 TEXT PRIMARY KEY,
  total_commission_kobo   INTEGER NOT NULL DEFAULT 0,  -- folded from archived CREDITED ambassador_commissions rows
  rows_archived           INTEGER NOT NULL DEFAULT 0,
  updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS ambassador_commission_rollup_apply (
  reference               TEXT PRIMARY KEY,       -- ambassador_commissions.id of the archived row
  user_id                 TEXT NOT NULL,
  total_commission_kobo   INTEGER NOT NULL DEFAULT 0
);

CREATE TRIGGER IF NOT EXISTS trg_ambassador_commission_rollup_apply
AFTER INSERT ON ambassador_commission_rollup_apply
BEGIN
  INSERT INTO ambassador_commission_rollup (user_id, total_commission_kobo, rows_archived)
  VALUES (NEW.user_id, NEW.total_commission_kobo, 1)
  ON CONFLICT(user_id) DO UPDATE SET
    total_commission_kobo = total_commission_kobo + NEW.total_commission_kobo,
    rows_archived        = rows_archived        + 1,
    updated_at = datetime('now');
END;


-- ---------------------------------------------------------------------
-- 6. Ambassador POOL rollup (withdrawable math) — the withdrawable
--    balance is computed from the wallet ledger: credits of type
--    'ambassador_commission'/'ambassador_tier_bonus' minus ALL debits
--    (same scoped-ledger shape as getWithdrawableBalance). The wallet_tx
--    retention job archives old wallet_transactions rows and only folds
--    funding credits into wallet_ledger_rollup — WITHOUT this table,
--    archived commission credits would vanish from the pool math and
--    ambassadors would lose withdrawable earnings older than the
--    archive window. The wallet_tx job additionally folds every
--    completed ambassador-type credit row into the apply table below
--    (idempotent by reference) BEFORE deleting it.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ambassador_wallet_credits_rollup (
  user_id                 TEXT PRIMARY KEY,
  ambassador_credits_kobo INTEGER NOT NULL DEFAULT 0,  -- folded from archived wallet credits of ambassador types
  rows_archived           INTEGER NOT NULL DEFAULT 0,
  updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS ambassador_wallet_credits_rollup_apply (
  reference               TEXT PRIMARY KEY,       -- wallet_transactions.reference of the archived credit
  user_id                 TEXT NOT NULL,
  amount_kobo             INTEGER NOT NULL DEFAULT 0
);

CREATE TRIGGER IF NOT EXISTS trg_ambassador_wallet_credits_rollup_apply
AFTER INSERT ON ambassador_wallet_credits_rollup_apply
BEGIN
  INSERT INTO ambassador_wallet_credits_rollup (user_id, ambassador_credits_kobo, rows_archived)
  VALUES (NEW.user_id, NEW.amount_kobo, 1)
  ON CONFLICT(user_id) DO UPDATE SET
    ambassador_credits_kobo = ambassador_credits_kobo + NEW.amount_kobo,
    rows_archived          = rows_archived          + 1,
    updated_at = datetime('now');
END;


-- ---------------------------------------------------------------------
-- 7. Feature flag + platform defaults (INSERT OR IGNORE, matching the
--    existing seed pattern in schema.sql).
-- ---------------------------------------------------------------------
INSERT OR IGNORE INTO feature_flags (key, label, description, is_enabled) VALUES
  ('ambassador_program', 'Ambassador Program', 'Approved-tier program: ongoing % commission on referred users'' purchases, monthly tier bonuses, and cash withdrawal of ambassador earnings', 1);

INSERT OR IGNORE INTO site_settings (key, label, description, value, value_type) VALUES
  ('ambassador_commission_pct', 'Ambassador: default commission %', 'Percentage of each referred user''s purchase credited to an approved ambassador, when the ambassador has no personal override. e.g. 2.5 = 2.5%. Set 0 to pause commission awarding.', '2.5', 'number'),
  ('ambassador_flat_bonus_kobo', 'Ambassador: default flat bonus (kobo)', 'Flat first-purchase bonus (in kobo) for referrals brought by an approved ambassador, when the ambassador has no personal override. Seeded to match the regular referral bonus so enabling the program changes nothing until you raise it.', '20000', 'number'),
  ('ambassador_commission_window_days', 'Ambassador: commission window (days)', 'How many days after a referred user signs up their purchases still earn the ambassador commission. 0 or empty = forever.', '0', 'number'),
  ('retention_ambassador_pending_days', 'Ambassador: stale pending applications, expire after (days)', 'Pending applications untouched for this long are auto-rejected as expired (reason includes the window), so they flow into the rejected-applications cleanup instead of piling up. Minimum 7. 0 disables.', '30', 'number');

-- Retention windows for the ambassador cleanup jobs live in
-- migrations/retention.sql (section 7), matching where every other
-- retention_ setting is seeded.


-- ---------------------------------------------------------------------
-- 8. OPTIONAL: tag column on withdrawals (run separately, NOT part of
--    this file's automatic run — see the PREFLIGHT note at the top).
--
--    PRAGMA first:
--      wrangler d1 execute zamoraxpay --remote --command "PRAGMA table_info(withdrawals);"
--
--    If the output shows NO `source_type` column (the expected block-1
--    shape) and you want the tag stored directly on the withdrawals
--    row, run this single statement:
--
--      ALTER TABLE withdrawals ADD COLUMN source_type TEXT;
--
--    (SQLite has no ADD COLUMN IF NOT EXISTS, so there is no purely
--    idempotent form; a "duplicate column name" error simply means it
--    is already there — ignore it. The service code detects the column
--    at runtime and writes 'ambassador_earnings' when present, falling
--    back to the ZPAMBWD- ledger reference tag otherwise, so payouts
--    are tagged correctly on EITHER schema even if this is skipped.)
-- ---------------------------------------------------------------------
