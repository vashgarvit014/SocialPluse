-- 0001_drive_onedrive_providers
--
-- Allows Google Drive and OneDrive as connection providers and as media asset
-- sources. Both columns carry CHECK constraints that reject unknown values with
-- SQLSTATE 23514 at insert time, which is how the YouTube rollout failed: the
-- code shipped, the constraint did not, and every connect attempt died in the
-- OAuth callback.
--
-- Safe to run repeatedly. Widening only -- no value is removed, so existing
-- rows always satisfy the new constraints and the ALTER cannot fail on data.
-- No rows are read, written or deleted.
--
-- PRE-FLIGHT (run before, record the numbers; this migration is DDL-only and
-- must leave both counts identical afterwards):
--   SELECT count(*) AS connections FROM platform_connections;
--   SELECT count(*) AS assets FROM media_assets;
--   SELECT 'already applied' FROM schema_migrations
--    WHERE version = '0001_drive_onedrive_providers';   -- no row = not yet applied
--
-- VALIDATE (expect both to print 't'):
--   SELECT pg_get_constraintdef(oid) LIKE '%googledrive%' AND
--          pg_get_constraintdef(oid) LIKE '%onedrive%'
--     FROM pg_constraint WHERE conname = 'platform_connections_platform_check';
--   SELECT pg_get_constraintdef(oid) LIKE '%GOOGLE_DRIVE_IMPORT%' AND
--          pg_get_constraintdef(oid) LIKE '%ONEDRIVE_IMPORT%'
--     FROM pg_constraint WHERE conname = 'media_assets_source_check';
--   -- and re-run the two pre-flight counts: both must be unchanged.
--
-- ROLLBACK (only if no googledrive/onedrive rows exist -- check first with
--   SELECT platform, count(*) FROM platform_connections
--    WHERE platform IN ('googledrive','onedrive') GROUP BY platform;
--  a non-empty result means rolling back would orphan live connections):
--   ALTER TABLE platform_connections DROP CONSTRAINT platform_connections_platform_check;
--   ALTER TABLE platform_connections ADD CONSTRAINT platform_connections_platform_check
--     CHECK (platform IN ('facebook','instagram','linkedin','canva','youtube'));
--   ALTER TABLE media_assets DROP CONSTRAINT media_assets_source_check;
--   ALTER TABLE media_assets ADD CONSTRAINT media_assets_source_check CHECK (source IN (
--     'UPLOAD','AI_GENERATED','CANVA_IMPORT','BRANDED','CAROUSEL','OTHER','AI','CANVA','SESSION'));
--   DELETE FROM schema_migrations WHERE version = '0001_drive_onedrive_providers';

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS schema_migrations (
  version     TEXT PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE platform_connections DROP CONSTRAINT IF EXISTS platform_connections_platform_check;
ALTER TABLE platform_connections ADD CONSTRAINT platform_connections_platform_check
  CHECK (platform IN ('facebook', 'instagram', 'linkedin', 'canva', 'youtube', 'googledrive', 'onedrive'));

-- Legacy values ('AI', 'CANVA', 'SESSION') are retained: older rows were
-- written with them and dropping them would make those rows un-writable.
ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS media_assets_source_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_source_check CHECK (source IN (
  'UPLOAD', 'AI_GENERATED', 'CANVA_IMPORT', 'BRANDED', 'CAROUSEL', 'OTHER',
  'AI', 'CANVA', 'SESSION',
  'GOOGLE_DRIVE_IMPORT', 'ONEDRIVE_IMPORT'
));

INSERT INTO schema_migrations (version) VALUES ('0001_drive_onedrive_providers')
  ON CONFLICT (version) DO NOTHING;

COMMIT;
