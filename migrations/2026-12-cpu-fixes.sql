-- migrations/2026-12-cpu-fixes.sql
-- Blog broadcast push sweep (CPU / subrequest fix).
--
-- The publish flow no longer fans web pushes out inline. Instead,
-- /api/cron/push-sweep delivers ONE post's broadcast per invocation in
-- bounded batches, tracking its cursor in blog_push_progress (see the
-- batched broadcast sweep in src/services/blog.ts) until every
-- subscription has been sent. Only then is blog_posts.push_sent_at set
-- and the cursor row deleted.
--
-- This file was referenced by code but missing from the repo; it is
-- re-added here with everything the sweep needs.
--
-- NOTES ON RE-RUNNING (matches the other migrations in this project):
--   - The CREATE TABLE / CREATE INDEX below are idempotent (IF NOT
--     EXISTS) and safe to re-run.
--   - The two ALTER TABLE statements are NOT idempotent on D1. They
--     fail loudly with "duplicate column name" if the columns already
--     exist, which simply means that part is already applied.

-- 1. Blog post push columns ----------------------------------------------
-- send_push: the admin's "notify subscribers" checkbox on publish.
-- push_sent_at: set once the broadcast sweep has fully delivered the
-- post (NULL = pending / queued for the sweep).
ALTER TABLE blog_posts ADD COLUMN send_push INTEGER NOT NULL DEFAULT 0;
ALTER TABLE blog_posts ADD COLUMN push_sent_at TEXT;

-- 2. Broadcast cursor -------------------------------------------------------
-- One cursor row per post currently mid-broadcast. deleted once the
-- broadcast finishes, so the table stays tiny.
CREATE TABLE IF NOT EXISTS blog_push_progress (
  post_id TEXT PRIMARY KEY,
  -- Cursor: the rowid of the last push subscription that was processed.
  -- The next batch resumes strictly after this point.
  sent_count INTEGER NOT NULL DEFAULT 0,
  -- Total subscriptions the broadcast needs to reach (informational).
  total INTEGER,
  updated_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_blog_push_progress_updated
  ON blog_push_progress (updated_at);
