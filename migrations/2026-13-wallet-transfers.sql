-- ============================================================================
-- 2026-13 WALLET-TO-WALLET TRANSFERS (re-runnable; IF NOT EXISTS / OR IGNORE)
-- ============================================================================
-- Lets a user send wallet money to another user by phone number. Received
-- money (ledger type 'wallet_transfer_in') is deliberately NOT a funding
-- credit: it can be spent on any service but never withdrawn and never
-- re-sent, so a transfer can never be traded into a withdrawal or looped
-- through the funded pool. See src/services/walletTransfer.ts and the
-- funded-pool math in src/services/withdrawals.ts.
-- ============================================================================

-- Audit table (parallel to withdrawals, needed for admin visibility/reversal)
CREATE TABLE IF NOT EXISTS wallet_transfers (
  id TEXT PRIMARY KEY,
  sender_user_id TEXT NOT NULL REFERENCES users(id),
  recipient_user_id TEXT NOT NULL REFERENCES users(id),
  sender_phone TEXT NOT NULL,
  recipient_phone TEXT NOT NULL,
  amount_kobo INTEGER NOT NULL,
  fee_kobo INTEGER NOT NULL DEFAULT 0,
  net_amount_kobo INTEGER NOT NULL,
  note TEXT,
  sender_reference TEXT NOT NULL UNIQUE,    -- debit wallet_transactions.reference (ZPXFR-<id>)
  recipient_reference TEXT NOT NULL UNIQUE, -- credit wallet_transactions.reference (ZPXFRIN-<id>)
  status TEXT NOT NULL DEFAULT 'completed', -- 'completed' | 'reversed'
  reversed_at TEXT,
  reversed_by TEXT REFERENCES users(id),
  reversal_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_wallet_transfers_sender ON wallet_transfers(sender_user_id);
CREATE INDEX IF NOT EXISTS idx_wallet_transfers_recipient ON wallet_transfers(recipient_user_id);

-- Fix existing gap: blocked_numbers has no CREATE TABLE anywhere, yet
-- requireAuth's blocked-gate (requirePurchaser), signup, and purchaseFlow all
-- depend on it. Fail-open reads in src/services/blockedNumbers.ts mean a
-- deployment without this table silently had no blocklist - this migration
-- finally lands it. Re-runnable and harmless when the table already exists.
CREATE TABLE IF NOT EXISTS blocked_numbers (
  phone_key TEXT PRIMARY KEY,
  phone_display TEXT,
  reason TEXT,
  blocked_at TEXT NOT NULL DEFAULT (datetime('now')),
  blocked_by TEXT
);

-- Feature flag (same table/pattern as data_gifting)
INSERT OR IGNORE INTO feature_flags (key, label, description, is_enabled)
VALUES ('wallet_transfers', 'Wallet Transfers', 'Allow users to send wallet balance to another user by phone number', 0);

-- Admin-configurable limits. Flat: the same for every account, no tiering.
INSERT OR IGNORE INTO site_settings (key, label, description, value, value_type) VALUES
  ('transfer_min_amount_kobo', 'Minimum transfer amount', 'Smallest amount a user can send in one transfer', '10000', 'number'),
  ('transfer_max_amount_kobo', 'Maximum transfer amount', 'Per-transfer cap, applies to every account', '5000000', 'number'),
  ('transfer_daily_limit_kobo', 'Daily transfer limit', 'Total a user can send per day, applies to every account', '10000000', 'number'),
  ('transfer_fee_kobo', 'Transfer fee', 'Flat fee per transfer (0 = free)', '0', 'number'),
  ('transfer_new_account_cooldown_hours', 'New account send cooldown', 'Hours after signup before an account may send transfers', '72', 'number');

-- Retention window for the closed-transfer cleanup job (see src/services/retention.ts)
INSERT OR IGNORE INTO site_settings (key, label, description, value, value_type) VALUES
  ('retention_wallet_transfers_days', 'Retention: closed wallet transfers', 'Days to keep completed or reversed transfer records. They are audit copies only: all money math reads the wallet ledger, so deleting old rows cannot move a balance', '180', 'number');
