-- migrations/2026-12-mysubwallet.sql
-- One-time migration for EXISTING deployed D1 databases picking up the
-- mySubwallet integration plus its Bulk SMS, eSIM and Airtime-to-Cash
-- verticals (December 2026). On a FRESH database every statement here is
-- already covered by migrations/schema.sql and running this file is a
-- harmless no-op (CREATE TABLE IF NOT EXISTS + INSERT OR IGNORE).
--
-- Run it once against the deployed database:
--
--   wrangler d1 execute ZAMORAXPAY_DB --file=migrations/2026-12-mysubwallet.sql --remote
--
-- No ALTER TABLE statements are included: nothing here modifies an
-- existing table, so the file is safe to re-run.
--
-- What this migration does:
--   1. Creates bulk_sms_orders, esim_orders, esim_catalog_cache and
--      a2c_transfers (the three verticals that deliberately do NOT fit
--      vtu_orders - same pattern as international_topup_orders).
--   2. Seeds the mysubwallet vtu_provider_configs row (disabled until an
--      admin saves the API key and toggles it on), plus the clubkonnect
--      and inlomax rows that were missing from every seed file.
--   3. Seeds the new feature flags (service_bulk_sms, service_esim,
--      service_airtime_to_cash) and site settings (bulk SMS unit price,
--      recipient cap, eSIM markup, mySubwallet balance alert threshold).
CREATE TABLE IF NOT EXISTS bulk_sms_orders (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id),
  provider_key      TEXT NOT NULL,            -- 'mysubwallet'
  sender            TEXT NOT NULL,            -- max 11 chars, alphanumeric
  recipients_json   TEXT NOT NULL,            -- JSON array of normalized "2347..." strings
  recipient_count   INTEGER NOT NULL,
  message           TEXT NOT NULL,
  estimated_units   INTEGER NOT NULL,         -- units x recipients quoted before the send
  units             INTEGER,                  -- REAL units the provider reported back
  charged_kobo      INTEGER NOT NULL,         -- what the wallet was actually debited
  status            TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'success' | 'failed' | 'refunded' | 'needs_review'
  provider_reference TEXT,                    -- the request-id we sent (ZPBULK-<orderId>)
  failure_reason    TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_bulk_sms_user ON bulk_sms_orders(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_bulk_sms_status ON bulk_sms_orders(status);

CREATE TABLE IF NOT EXISTS esim_orders (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id),
  provider_key      TEXT NOT NULL,            -- 'mysubwallet'
  provider_esim_id  TEXT,                     -- mySubwallet data.id (set once the buy responds)
  transid           TEXT,                     -- mySubwallet data.transid
  package_id        TEXT NOT NULL,
  package_name      TEXT NOT NULL,
  package_type      TEXT NOT NULL,            -- 'DATA-ONLY' | 'DATA-VOICE-SMS'
  country_code      TEXT,                     -- 'ES' etc; NULL for global packages
  country_name      TEXT,                     -- 'Spain' or 'Global'
  iccid             TEXT,
  universal_link    TEXT,                     -- SECRET: Apple install link. Never logged.
  activation_code   TEXT,                     -- SECRET: LPA string. Never logged.
  plan_status       INTEGER,                  -- provider's own provisioning flag (0 -> 1)
  sim_applied        INTEGER,                 -- 1 when the vendor provisioned instantly
  provider_price_kobo INTEGER NOT NULL,       -- provider price_ngn re-quoted at buy time x 100
  charged_kobo      INTEGER NOT NULL,         -- what the wallet was debited (price + markup)
  status            TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'success' | 'failed' | 'refunded' | 'needs_review' | 'provisioning'
  parent_order_id   TEXT REFERENCES esim_orders(id), -- set when this row IS a top-up
  expires_at        TEXT,
  failure_reason    TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_esim_orders_user ON esim_orders(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_esim_orders_status ON esim_orders(status);
CREATE INDEX IF NOT EXISTS idx_esim_orders_parent ON esim_orders(parent_order_id);

CREATE TABLE IF NOT EXISTS esim_catalog_cache (
  id                TEXT PRIMARY KEY,         -- 'country:<id>' or 'package:<provider package id>'
  kind              TEXT NOT NULL,            -- 'country' | 'package'
  country_id        TEXT,                     -- provider country id (packages)
  country_code      TEXT,
  country_name      TEXT,
  image_url         TEXT,
  package_id        TEXT,
  name              TEXT,
  data_quantity     REAL,
  data_unit         TEXT,
  package_validity  INTEGER,
  package_validity_unit TEXT,
  price_ngn         REAL,
  package_type      TEXT,
  is_global         INTEGER NOT NULL DEFAULT 0,
  last_synced_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_esim_cache_kind ON esim_catalog_cache(kind, country_id);

CREATE TABLE IF NOT EXISTS a2c_transfers (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id),
  provider_key      TEXT NOT NULL,            -- 'mysubwallet'
  network           TEXT NOT NULL,            -- 'MTN' | 'AIRTEL' | 'GLO'
  phone             TEXT NOT NULL,            -- the sending line
  amount_naira      INTEGER NOT NULL,
  credited_kobo     INTEGER NOT NULL DEFAULT 0, -- what the user's wallet was credited
  credit_rate_percent INTEGER NOT NULL DEFAULT 80, -- admin-set rate snapshot at convert time
  step              TEXT NOT NULL DEFAULT 'otp_requested', -- 'otp_requested' | 'otp_confirmed' | 'converted' | 'glo_link_sent' | 'claim_submitted' | 'done' | 'failed'
  data_token        TEXT,                     -- provider's opaque step token: step 1 returns it, step 2 returns the one step 3 needs
  transid           TEXT,                     -- mySubwallet transid (unique per transfer; credit idempotency key)
  reference         TEXT,                     -- Glo flow reference
  dial_code         TEXT,                     -- Glo flow: the code the customer dials
  glo_link          TEXT,                     -- Glo flow: one-time sign-in URL
  glo_link_expires_at TEXT,
  callback_url      TEXT,
  claim_id          INTEGER,                  -- debit-SMS claim id when one was filed
  status            TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'success' | 'failed' | 'claimed' | 'needs_review'
  failure_reason    TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_a2c_user ON a2c_transfers(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_a2c_transid ON a2c_transfers(transid);

-- Provider seeds. mySubwallet ships disabled until the admin saves the API
-- token (obtained once via POST /api/user with HTTP Basic) and presses
-- "Sync from mySubwallet" on Provider Plan Mappings, then enables the row.
INSERT OR IGNORE INTO vtu_provider_configs (provider_key, label, is_enabled, priority, supports_services) VALUES
  ('clubkonnect',  'ClubKonnect',  0, 7, '["airtime","data","cable","electricity","betting","exam_pin","epin"]'),
  ('inlomax',      'Inlomax',      0, 8, '["airtime","data","cable","electricity","exam_pin"]'),
  ('mysubwallet',  'mySubwallet',  0, 10, '["airtime","data","cable","electricity","exam_pin","betting","bulk_sms","esim","airtime_to_cash"]');

INSERT OR IGNORE INTO feature_flags (key, label, description, is_enabled) VALUES
  ('service_bulk_sms', 'Bulk SMS', 'Allow users to send bulk SMS from their wallet', 1),
  ('service_esim', 'eSIM Bundles', 'Allow users to buy and top up international eSIM data bundles', 1),
  ('service_airtime_to_cash', 'Airtime to Cash', 'Allow users to convert airtime to wallet cash through the API flow (falls back to the info page when no provider is enabled)', 1);

INSERT OR IGNORE INTO site_settings (key, label, description, value, value_type) VALUES
  ('bulk_sms_price_per_unit_kobo', 'Bulk SMS: Price Per Unit', 'What one SMS unit costs the customer, in kobo (e.g. 400 = ₦4.00 per unit)', '400', 'number'),
  ('bulk_sms_max_recipients', 'Bulk SMS: Max Recipients Per Send', 'Upper cap on how many numbers one bulk SMS request may carry (mySubwallet does not publish a limit, so this is our own guard)', '500', 'number'),
  ('esim_markup_pct', 'eSIM: Markup %', 'Percentage added on top of the provider''s live price_ngn re-quote at buy time (e.g. 5 = 5%). The customer is NEVER charged from the cached catalog price', '5', 'number'),
  ('mysubwallet_low_balance_threshold_kobo', 'mySubwallet: Low Balance Alert Threshold', 'When the provider wallet balance (kobo) drops below this, an alert fires through the admin notification path (0 = alerts off)', '5000000', 'number'),
  ('mysubwallet_low_balance_notified_at', 'mySubwallet: Last Low Balance Alert', 'Internal marker: when the last low-balance alert fired, so the daily check does not repeat it every run', '', 'text');
