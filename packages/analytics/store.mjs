import { randomUUID } from 'node:crypto';

// Persistence for analytics captures. Every query is scoped by user_id; no
// method accepts a caller-supplied user filter, so one user's analytics can
// never be read through another user's request.
export function createAnalyticsStore(pool) {
  return {
    // Idempotent per (user, platform, post, day): re-running a sync on the
    // same day refreshes that day's reading instead of appending duplicates.
    async upsertPostMetrics(userId, platform, rows) {
      if (!userId || !rows?.length) return 0;
      const now = new Date().toISOString();
      let written = 0;
      for (const row of rows) {
        const { rowCount } = await pool.query(
          `INSERT INTO analytics_post_metrics
             (id, user_id, platform, platform_post_id, published_post_id, title, published_at,
              captured_at, captured_date, views, likes, comments, shares, reach, impressions,
              availability, raw_provider_metrics)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,($8::timestamptz)::date,$9,$10,$11,$12,$13,$14,$15,$16)
           ON CONFLICT (user_id, platform, platform_post_id, captured_date)
             DO UPDATE SET captured_at = EXCLUDED.captured_at, title = EXCLUDED.title,
                           published_at = COALESCE(EXCLUDED.published_at, analytics_post_metrics.published_at),
                           views = EXCLUDED.views, likes = EXCLUDED.likes, comments = EXCLUDED.comments,
                           shares = EXCLUDED.shares, reach = EXCLUDED.reach, impressions = EXCLUDED.impressions,
                           availability = EXCLUDED.availability,
                           raw_provider_metrics = EXCLUDED.raw_provider_metrics`,
          [randomUUID(), userId, platform, row.platformPostId, row.publishedPostId ?? null,
           row.title ?? null, row.publishedAt ?? null, now,
           row.views ?? null, row.likes ?? null, row.comments ?? null, row.shares ?? null,
           row.reach ?? null, row.impressions ?? null, row.availability || 'AVAILABLE',
           JSON.stringify(row.raw || {})],
        );
        written += rowCount || 0;
      }
      return written;
    },

    async upsertAccountSnapshot(userId, platform, snapshot) {
      if (!userId || !snapshot?.accountId) return false;
      const now = new Date().toISOString();
      const { rowCount } = await pool.query(
        `INSERT INTO analytics_account_snapshots
           (id, user_id, platform, platform_account_id, captured_at, captured_date, followers, subscribers, views, raw_provider_metrics)
         VALUES ($1,$2,$3,$4,$5::timestamptz,($5::timestamptz)::date,$6,$7,$8,$9)
         ON CONFLICT (user_id, platform, platform_account_id, captured_date)
           DO UPDATE SET captured_at = EXCLUDED.captured_at, followers = EXCLUDED.followers,
                         subscribers = EXCLUDED.subscribers, views = EXCLUDED.views,
                         raw_provider_metrics = EXCLUDED.raw_provider_metrics`,
        [randomUUID(), userId, platform, snapshot.accountId, now,
         snapshot.followers ?? null, snapshot.subscribers ?? null, snapshot.views ?? null,
         JSON.stringify(snapshot.raw || {})],
      );
      return (rowCount || 0) > 0;
    },

    async setSyncState(userId, platform, { status, lastError = null, cursor = null, touchSyncedAt = false }) {
      await pool.query(
        `INSERT INTO analytics_sync_state (user_id, platform, last_sync_at, status, cursor, last_error, updated_at)
         VALUES ($1,$2, CASE WHEN $6 THEN now() ELSE NULL END, $3, $4, $5, now())
         ON CONFLICT (user_id, platform)
           DO UPDATE SET status = EXCLUDED.status, cursor = EXCLUDED.cursor, last_error = EXCLUDED.last_error,
                         last_sync_at = CASE WHEN $6 THEN now() ELSE analytics_sync_state.last_sync_at END,
                         updated_at = now()`,
        [userId, platform, status, cursor, lastError, touchSyncedAt],
      );
    },

    async getSyncState(userId) {
      const { rows } = await pool.query(
        `SELECT platform, last_sync_at, status, last_error FROM analytics_sync_state WHERE user_id = $1`,
        [userId],
      );
      return rows;
    },

    // Latest reading per post within the window, so a post synced on several
    // days is counted once rather than summed across its own history.
    async latestPostMetrics(userId, platform, since) {
      const { rows } = await pool.query(
        `SELECT DISTINCT ON (platform_post_id)
                platform_post_id, title, published_at, captured_at, views, likes, comments,
                shares, reach, impressions, availability
           FROM analytics_post_metrics
          WHERE user_id = $1 AND platform = $2 AND captured_at >= $3
          ORDER BY platform_post_id, captured_at DESC`,
        [userId, platform, since],
      );
      return rows;
    },

    async accountSnapshots(userId, platform, since) {
      const { rows } = await pool.query(
        `SELECT captured_date, followers, subscribers, views
           FROM analytics_account_snapshots
          WHERE user_id = $1 AND platform = $2 AND captured_at >= $3
          ORDER BY captured_date ASC`,
        [userId, platform, since],
      );
      return rows;
    },
  };
}
