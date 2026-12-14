-- One-time migration for EXISTING deployed D1 databases picking up the
-- Nomba integration (December 2026). On a FRESH database this table is
-- already created by migrations/schema.sql (SECTION 1) and running this
-- file is a harmless no-op (CREATE TABLE IF NOT EXISTS + CREATE INDEX
-- IF NOT EXISTS).
--
-- Why this exists: user_virtual_accounts is a brand-NEW table, so
-- CREATE TABLE IF NOT EXISTS in schema.sql only takes effect on a
-- database that doesn't already have the core tables - the same caveat
-- the schema.sql header documents for vtu_webhook_events. On an existing
-- deployed D1, run THIS file once:
--
--   wrangler d1 execute ZAMORAXPAY_DB --file=migrations/2026-12-user-virtual-accounts.sql --remote
--
-- No ALTER TABLE statements are needed: nothing in this migration
-- modifies an existing table, so it is safe to re-run.
--
-- What the table is for: one dedicated Nomba virtual account (NUBAN)
-- per user for wallet funding ("static/reusable VA" model). Money
-- transferred to it at any time is webhooked by Nomba and credited to
-- the owning user's wallet; the Nomba webhook resolves the user by
-- looking up the receiving account number HERE. See
-- src/services/providers/payment/nomba.ts and
-- app/api/wallet/webhooks/nomba/route.ts.
--
-- Also note: this integration adds 'nomba' seed rows to
-- payment_provider_configs and vtu_provider_configs. Those are plain
-- INSERT OR IGNORE statements in schema.sql, so re-running schema.sql
-- against the existing D1 (or executing just those INSERT statements
-- copied from it) seeds them safely.
CREATE TABLE IF NOT EXISTS user_virtual_accounts (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id),
  provider          TEXT NOT NULL,            -- 'nomba'
  account_number    TEXT NOT NULL,
  account_name      TEXT,
  bank_name         TEXT,
  bank_code         TEXT,
  provider_account_reference TEXT,            -- Nomba's own account/customer ID
  is_active         INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_user_va_account_number ON user_virtual_accounts(account_number);
