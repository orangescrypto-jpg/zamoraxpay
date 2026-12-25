-- ============================================================================
-- 2026-12 RETENTION + PROMO FEATURES (run ONCE against an EXISTING D1 db)
-- ============================================================================
-- Adds four features in one file so a single `wrangler d1 execute` upgrades
-- an existing deployment:
--
--   1. DATA GIFTING          - vtu_orders.gift_message column
--   2. ADMIN PROMO CODES     - promo_codes + promo_code_redemptions tables
--   3. SAVINGS VAULT         - savings_vaults table
--   4. Feature flags for the three above
--
-- NOTE: ALTER TABLE ADD COLUMN is NOT idempotent on D1 (it errors if the
-- column already exists) - same "run once by hand" rule as the other dated
-- migration files in this folder. Every CREATE TABLE here IS idempotent.
-- Fresh installs get the same objects from migrations/schema.sql instead.
--
-- REMOVING THE RETENTION FEATURES LATER: drop the three new tables, the
-- promo_code_redemptions/promo_codes rows go with them, and the three
-- feature_flags rows can be deleted. vtu_orders.gift_message can stay
-- (NULL for every non-gift order) or be dropped the same way it was added.
-- ============================================================================

-- ── 1. Data gifting ─────────────────────────────────────────────────────────
-- Optional note the buyer attaches when a purchase is explicitly a gift for
-- the recipient number. NULL for every ordinary purchase.
ALTER TABLE vtu_orders ADD COLUMN gift_message TEXT;

-- ── 2. Admin-issued promo/coupon codes ──────────────────────────────────────
-- Admin creates codes at /admin/promo-codes. A code is either GENERAL
-- (service_type NULL - works on any service) or SPECIFIC to one service type.
-- Discount is a percentage (1-100) or a flat kobo amount.
CREATE TABLE IF NOT EXISTS promo_codes (
  id                      TEXT PRIMARY KEY,
  code                    TEXT NOT NULL UNIQUE,  -- what the customer types at checkout (stored uppercase)
  description             TEXT,
  discount_type           TEXT NOT NULL DEFAULT 'percentage', -- 'percentage' | 'flat'
  discount_value          INTEGER NOT NULL,      -- percentage: 1-100 | flat: kobo
  max_discount_kobo       INTEGER NOT NULL DEFAULT 0, -- 0 = no cap (percentage codes)
  min_purchase_kobo       INTEGER NOT NULL DEFAULT 0,
  service_type            TEXT,                  -- NULL = general (all services)
  starts_at               TEXT,                  -- NULL = usable immediately
  expires_at              TEXT,                  -- NULL = never expires
  max_redemptions         INTEGER NOT NULL DEFAULT 0, -- 0 = unlimited
  max_redemptions_per_user INTEGER NOT NULL DEFAULT 1,
  times_used              INTEGER NOT NULL DEFAULT 0,
  is_enabled              INTEGER NOT NULL DEFAULT 1,
  created_by              TEXT,
  created_at              TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_promo_codes_enabled ON promo_codes (is_enabled, service_type);

-- One row per successful (or in-flight) redemption, keyed UNIQUE on order_id
-- so a refunded/failed order releases its redemption by simple DELETE.
CREATE TABLE IF NOT EXISTS promo_code_redemptions (
  id             TEXT PRIMARY KEY,
  promo_code_id  TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  order_id       TEXT NOT NULL UNIQUE,
  discount_kobo  INTEGER NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_promo_code_redemptions_code_user ON promo_code_redemptions (promo_code_id, user_id);
CREATE INDEX IF NOT EXISTS idx_promo_code_redemptions_user ON promo_code_redemptions (user_id);

-- ── 3. Savings vault ────────────────────────────────────────────────────────
-- A user-created pot: money is moved OUT of the main wallet into the vault
-- (ledger type 'savings_lock') and back ('savings_unlock'). Vaulted money is
-- spend-only once unlocked (it is NOT a withdrawable rewards pool) - the
-- vault is an earmark for future purchases, most of all airtime/data.
CREATE TABLE IF NOT EXISTS savings_vaults (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  name         TEXT NOT NULL,
  target_kobo  INTEGER NOT NULL DEFAULT 0, -- 0 = no target, just a pot
  balance_kobo INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,                       -- NULL = no target date (unlock always allowed)
  is_active    INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_savings_vaults_user ON savings_vaults (user_id);

-- ── 4. Feature flags ────────────────────────────────────────────────────────
INSERT OR IGNORE INTO feature_flags (key, label, description, is_enabled) VALUES
  ('promo_codes',   'Promo Codes',   'Let customers enter admin-issued promo/coupon codes at checkout for a percentage or flat discount.', 1),
  ('savings_vault', 'Savings Vault', 'Let customers lock wallet money into named vaults so it is earmarked for future purchases instead of being spent accidentally.', 1),
  ('data_gifting',  'Send as Gift',  'Let customers attach a gift message when buying airtime/data for someone else, with a gift badge in history and a shareable gift notification.', 1);
