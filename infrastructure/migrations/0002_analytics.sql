-- 0002_analytics
--
-- Storage for provider analytics. Metrics are snapshotted rather than
-- overwritten in place, so a later capture never destroys the earlier reading
-- a chart was drawn from.
--
-- Safe to run repeatedly: every object is IF NOT EXISTS and no existing table
-- is altered. Creates nothing that existing code reads or writes.
--
-- PRE-FLIGHT:
--   SELECT 'already applied' FROM schema_migrations WHERE version = '0002_analytics';
--
-- VALIDATE (expect 3):
--   SELECT count(*) FROM information_schema.tables
--    WHERE table_name IN ('analytics_post_metrics','analytics_account_snapshots','analytics_sync_state');
--
-- ROLLBACK (these tables are additive; dropping them loses captured history
-- but affects no other feature):
--   DROP TABLE IF EXISTS analytics_post_metrics;
--   DROP TABLE IF EXISTS analytics_account_snapshots;
--   DROP TABLE IF EXISTS analytics_sync_state;
--   DELETE FROM schema_migrations WHERE version = '0002_analytics';

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS schema_migrations (
  version     TEXT PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per (post, capture window). captured_date keeps the upsert
-- idempotent: re-syncing the same day updates that day's reading instead of
-- appending a near-duplicate row every refresh.
CREATE TABLE IF NOT EXISTS analytics_post_metrics (
  id                   UUID PRIMARY KEY,
  user_id              UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform             TEXT NOT NULL CHECK (platform IN ('youtube','facebook','instagram','linkedin','whatsapp')),
  platform_post_id     TEXT NOT NULL,
  published_post_id    TEXT,
  title                TEXT,
  published_at         TIMESTAMPTZ,
  captured_at          TIMESTAMPTZ NOT NULL,
  captured_date        DATE NOT NULL,
  -- NULL means the provider does not expose this metric. It is never
  -- coalesced to 0, so the UI can say "Not available" truthfully.
  views                BIGINT,
  likes                BIGINT,
  comments             BIGINT,
  shares               BIGINT,
  reach                BIGINT,
  impressions          BIGINT,
  availability         TEXT NOT NULL DEFAULT 'AVAILABLE'
                         CHECK (availability IN ('AVAILABLE','NOT_FOUND','PRIVATE','ERROR')),
  raw_provider_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (user_id, platform, platform_post_id, captured_date)
);

CREATE INDEX IF NOT EXISTS idx_apm_user_platform_captured
  ON analytics_post_metrics (user_id, platform, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_apm_user_published
  ON analytics_post_metrics (user_id, published_at DESC);

CREATE TABLE IF NOT EXISTS analytics_account_snapshots (
  id                   UUID PRIMARY KEY,
  user_id              UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform             TEXT NOT NULL CHECK (platform IN ('youtube','facebook','instagram','linkedin','whatsapp')),
  platform_account_id  TEXT NOT NULL,
  captured_at          TIMESTAMPTZ NOT NULL,
  captured_date        DATE NOT NULL,
  followers            BIGINT,
  subscribers          BIGINT,
  views                BIGINT,
  raw_provider_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (user_id, platform, platform_account_id, captured_date)
);

CREATE INDEX IF NOT EXISTS idx_aas_user_platform_captured
  ON analytics_account_snapshots (user_id, platform, captured_at DESC);

CREATE TABLE IF NOT EXISTS analytics_sync_state (
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform      TEXT NOT NULL CHECK (platform IN ('youtube','facebook','instagram','linkedin','whatsapp')),
  last_sync_at  TIMESTAMPTZ,
  status        TEXT NOT NULL DEFAULT 'IDLE'
                  CHECK (status IN ('IDLE','SYNCING','OK','RATE_LIMITED','RECONNECT_REQUIRED','ERROR')),
  cursor        TEXT,
  last_error    TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, platform)
);

INSERT INTO schema_migrations (version) VALUES ('0002_analytics')
  ON CONFLICT (version) DO NOTHING;

COMMIT;
