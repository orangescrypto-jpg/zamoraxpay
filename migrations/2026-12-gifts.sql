-- ============================================================================
-- 2026-12 GIFT SERVICES (re-runnable; CREATE TABLE IF NOT EXISTS / INSERT OR
-- IGNORE only - NO ALTERs, safe to run again against an existing D1 db)
-- ============================================================================
-- Adds gift codes: a creator pays from their wallet up front and receives a
-- shareable code; a logged-in redeemer claims the code and the value is
-- delivered (airtime, data, wallet credit, cable, electricity, exam PIN).
--
-- POOL POLICY (see src/services/withdrawals.ts + src/services/gifts.ts):
--   - 'gift_create'  : debit, reduces the funded pool like any purchase.
--   - 'gift_refund'  : credit, SPEND-ONLY (never a funding credit), so
--                      cancel/refund cycles cannot mint withdrawable money.
--   - 'gift_redeem'  : credit to the REDEEMER's wallet, SPEND-ONLY as well -
--                      receiving a gift can never be traded into a withdrawal.
-- ============================================================================

-- ── gift_batches ────────────────────────────────────────────────────────────
-- Bulk giveaway: ONE debit for the whole batch (ZPGIFTBATCH-<batchId>), then
-- one gift code per unit inserted only after the debit succeeds.
CREATE TABLE IF NOT EXISTS gift_batches (
  id                TEXT PRIMARY KEY,
  creator_user_id   TEXT NOT NULL REFERENCES users(id),
  type              TEXT NOT NULL,   -- 'airtime' | 'data' | 'wallet_fund' | 'cable'
  label             TEXT,            -- creator's own batch label
  shared_message    TEXT,            -- message shared with every code in the batch
  quantity          INTEGER NOT NULL,
  unit_amount_kobo  INTEGER NOT NULL,
  total_debited_kobo INTEGER NOT NULL,
  network_or_biller TEXT,
  plan_code         TEXT,
  plan_label        TEXT,
  reference         TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL DEFAULT 'active', -- 'active' | 'cancelled'
  cancelled_at      TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_gift_batches_creator ON gift_batches(creator_user_id, created_at);

-- ── gifts ───────────────────────────────────────────────────────────────────
-- One row per gift code. The plaintext code is NEVER stored: code_hash is the
-- lookup key (SHA-256 of the normalized code), code_encrypted is an AES-GCM
-- copy only the creator's "My Gifts" view decrypts (key from env, see
-- src/services/gifts.ts).
CREATE TABLE IF NOT EXISTS gifts (
  id                TEXT PRIMARY KEY,
  code_hash         TEXT NOT NULL UNIQUE,
  code_encrypted    TEXT,
  type              TEXT NOT NULL,   -- 'airtime' | 'data' | 'wallet_fund' | 'cable' | 'electricity' | 'exam_pin'
  creator_user_id   TEXT NOT NULL REFERENCES users(id),
  batch_id          TEXT REFERENCES gift_batches(id),
  -- 'pending_payment' -> 'active' -> 'redeemed' | 'expired' | 'cancelled'
  -- 'redeeming' is a short-lived claim state (atomic redeem race guard).
  status            TEXT NOT NULL DEFAULT 'pending_payment',
  amount_kobo       INTEGER NOT NULL,     -- total the creator paid (charge incl. any fee), locked at creation
  base_amount_kobo  INTEGER NOT NULL DEFAULT 0, -- value passed to the provider (flexible-amount services)
  network_or_biller TEXT,            -- data network / cable biller / DISCO / exam body / airtime network (NULL = any)
  plan_code         TEXT,            -- data plan code / cable package / meter type / exam PIN type
  plan_label        TEXT,            -- human-readable label locked at creation (shown on check/redeem)
  quantity          INTEGER NOT NULL DEFAULT 1,  -- exam PIN quantity (1-5)
  recipient_phone   TEXT,            -- creator's intended recipient (informational only, never returned by /check)
  shared_message    TEXT,            -- optional note that rides the share link
  redeemer_user_id  TEXT REFERENCES users(id),
  redeemed_at       TEXT,
  last_order_id     TEXT,            -- vtu_orders.id of the redemption fulfillment order
  reference         TEXT NOT NULL UNIQUE, -- creator debit reference (ZPGIFT-<id> or the batch reference)
  refund_reference  TEXT UNIQUE,     -- ZPGIFTREF-<id> once a cancel/expiry refund has been claimed
  cancel_reason     TEXT,
  expires_at        TEXT NOT NULL,
  cancelled_at      TEXT,
  refunded_at       TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_gifts_creator ON gifts(creator_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_gifts_redeemer ON gifts(redeemer_user_id);
CREATE INDEX IF NOT EXISTS idx_gifts_status_expiry ON gifts(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_gifts_batch ON gifts(batch_id);
CREATE INDEX IF NOT EXISTS idx_gifts_last_order ON gifts(last_order_id);

-- ── gift_attempts ───────────────────────────────────────────────────────────
-- Rate limiting + audit for code checks and redemption attempts, and the
-- fraud signal store (same device/IP creating and redeeming across accounts).
-- Action: 'create' | 'check' | 'check_wrong' | 'redeem' | 'redeem_fail'.
CREATE TABLE IF NOT EXISTS gift_attempts (
  id                TEXT PRIMARY KEY,
  gift_id           TEXT,
  code_hash         TEXT,
  user_id           TEXT,
  ip                TEXT,
  device_hash       TEXT,
  action            TEXT NOT NULL,
  success           INTEGER NOT NULL DEFAULT 0,
  detail            TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_gift_attempts_user_time ON gift_attempts(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_gift_attempts_ip_time ON gift_attempts(ip, created_at);
CREATE INDEX IF NOT EXISTS idx_gift_attempts_hash_time ON gift_attempts(code_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_gift_attempts_device_time ON gift_attempts(device_hash, created_at);

-- ── Feature flags: master + one per gift type ───────────────────────────────
INSERT OR IGNORE INTO feature_flags (key, label, description, is_enabled) VALUES
  ('service_gift', 'Gift Services', 'Master switch for gift codes (creating, checking and redeeming gifts)', 0),
  ('service_gift_airtime', 'Gift: Airtime', 'Airtime gift codes. Any network can redeem', 0),
  ('service_gift_data', 'Gift: Data', 'Data gift codes, locked to one network and plan', 0),
  ('service_gift_wallet_fund', 'Gift: Wallet Fund', 'Gift codes that credit the redeemer wallet', 0),
  ('service_gift_cable', 'Gift: Cable TV', 'Cable TV gift codes (DSTV, GOtv, StarTimes, Showmax)', 0),
  ('service_gift_electricity', 'Gift: Electricity', 'Electricity gift codes (DISCO, meter type and amount)', 0),
  ('service_gift_exam_pin', 'Gift: Exam PIN', 'Exam PIN gift codes (WAEC, NECO, JAMB, NABTEB)', 0);

-- ── Settings ────────────────────────────────────────────────────────────────
-- Amounts are kobo. Expiry days and limits are plain counts.
INSERT OR IGNORE INTO site_settings (key, label, description, value, value_type) VALUES
  ('gift_airtime_min_kobo', 'Gift airtime minimum', 'Smallest airtime gift amount', '50000', 'number'),
  ('gift_airtime_max_kobo', 'Gift airtime maximum', 'Largest airtime gift amount', '50000000', 'number'),
  ('gift_expiry_days', 'Gift expiry days', 'Days before an unredeemed gift code expires and auto-refunds the creator', '30', 'number'),
  ('gift_daily_create_limit_retail', 'Daily gift creation limit (retail)', 'Max gift codes a retail account can create per day', '10', 'number'),
  ('gift_daily_create_limit_reseller', 'Daily gift creation limit (reseller)', 'Max gift codes a reseller account can create per day', '50', 'number'),
  ('gift_new_account_daily_redeem_limit', 'New account daily redemption limit', 'Max gifts an account younger than 7 days can redeem per day', '3', 'number'),
  ('gift_bulk_max_quantity_retail', 'Bulk gift max codes (retail)', 'Max codes per bulk batch for retail accounts', '30', 'number'),
  ('gift_bulk_max_quantity_reseller', 'Bulk gift max codes (reseller)', 'Max codes per bulk batch for reseller accounts', '100', 'number');

-- ── Retention windows for the new cleanup jobs (see src/services/retention.ts)
INSERT OR IGNORE INTO site_settings (key, label, description, value, value_type) VALUES
  ('retention_gift_attempts_days', 'Retention: gift check and redeem attempts', 'Days to keep gift rate-limit and audit rows', '60', 'number'),
  ('retention_gifts_closed_days', 'Retention: closed gift codes', 'Days to keep cancelled or expired gift rows (money already refunded or redeemed)', '365', 'number');
