-- 0003_analytics_multiplatform
--
-- Extends the analytics tables for Facebook, Instagram and LinkedIn. Written
-- as ADD COLUMN IF NOT EXISTS so it applies whether or not 0002 has run yet,
-- and re-running it is a no-op.
--
-- Every added column is nullable with no default: a NULL means "this provider
-- does not expose the metric", which the UI renders as "Not available". A
-- default of 0 would assert a measurement that was never taken.
--
-- PRE-FLIGHT:
--   SELECT count(*) FROM analytics_post_metrics;        -- record, must not change
--   SELECT 'applied' FROM schema_migrations WHERE version = '0003_analytics_multiplatform';
--
-- VALIDATE (expect 6):
--   SELECT count(*) FROM information_schema.columns
--    WHERE table_name = 'analytics_post_metrics'
--      AND column_name IN ('account_id','reactions','saves','clicks','engagement','content_type');
--
-- ROLLBACK (additive columns; dropping them loses captured values but breaks
-- nothing else):
--   ALTER TABLE analytics_post_metrics
--     DROP COLUMN IF EXISTS account_id, DROP COLUMN IF EXISTS reactions,
--     DROP COLUMN IF EXISTS saves, DROP COLUMN IF EXISTS clicks,
--     DROP COLUMN IF EXISTS engagement, DROP COLUMN IF EXISTS content_type,
--     DROP COLUMN IF EXISTS permalink;
--   ALTER TABLE analytics_account_snapshots DROP COLUMN IF EXISTS engagement;
--   ALTER TABLE analytics_sync_state DROP COLUMN IF EXISTS account_id;
--   DELETE FROM schema_migrations WHERE version = '0003_analytics_multiplatform';

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE analytics_post_metrics
  ADD COLUMN IF NOT EXISTS account_id    TEXT,
  ADD COLUMN IF NOT EXISTS reactions     BIGINT,
  ADD COLUMN IF NOT EXISTS saves         BIGINT,
  ADD COLUMN IF NOT EXISTS clicks        BIGINT,
  -- Sum of the interaction counts this provider actually returned. Stored
  -- rather than computed so a later scope change cannot silently alter the
  -- history of what was measured.
  ADD COLUMN IF NOT EXISTS engagement    BIGINT,
  ADD COLUMN IF NOT EXISTS content_type  TEXT,
  ADD COLUMN IF NOT EXISTS permalink     TEXT;

ALTER TABLE analytics_account_snapshots
  ADD COLUMN IF NOT EXISTS engagement BIGINT;

ALTER TABLE analytics_sync_state
  ADD COLUMN IF NOT EXISTS account_id TEXT;

CREATE INDEX IF NOT EXISTS idx_apm_user_platform_published
  ON analytics_post_metrics (user_id, platform, published_at DESC);

INSERT INTO schema_migrations (version) VALUES ('0003_analytics_multiplatform')
  ON CONFLICT (version) DO NOTHING;

COMMIT;
