import { refreshYouTubeToken, tokenCredentials, tokenNeedsRefresh } from '../youtube/index.mjs';
import { fetchChannelSnapshot, fetchVideoMetrics } from './youtube.mjs';
import { createAnalyticsStore } from './store.mjs';
import {
  fetchFacebookPageSnapshot, fetchFacebookPostMetrics,
  fetchInstagramAccountSnapshot, fetchInstagramMediaMetrics,
} from './meta.mjs';
import { fetchLinkedInPostMetrics } from './linkedin.mjs';
import { createLocalStats } from './local-stats.mjs';

// Facebook stores a page list; Instagram rides on the same connection, so the
// IG business account id is read from whichever page carries it.
async function metaConnection(pool, userId) {
  const { rows } = await pool.query(
    `SELECT credentials FROM platform_connections
      WHERE user_id = $1 AND platform = 'facebook' AND disconnected_at IS NULL
      ORDER BY updated_at DESC LIMIT 1`,
    [userId],
  );
  const creds = rows[0]?.credentials;
  if (!creds) return null;
  const pages = Array.isArray(creds.pages) ? creds.pages : [];
  const page = pages[0] || null;
  if (!page) return null;
  return {
    pageId: page.id,
    pageToken: page.accessToken || page.access_token || creds.userToken,
    igUserId: page.igUserId || page.instagramId || page.instagram_business_account?.id || null,
  };
}

// Which video ids belong to this user. Sourced from the upload sessions the
// publisher already records, so analytics never guesses at ownership and a
// user can only ever sync their own videos.
async function ownedYouTubeVideoIds(pool, userId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT provider_video_id FROM youtube_upload_sessions
      WHERE user_id = $1 AND provider_video_id IS NOT NULL`,
    [userId],
  );
  return rows.map((r) => r.provider_video_id).filter(Boolean);
}

async function youtubeCredentials(pool, userId, config, fetchImpl) {
  const { rows } = await pool.query(
    `SELECT id, credentials FROM platform_connections
      WHERE user_id = $1 AND platform = 'youtube' AND disconnected_at IS NULL
      ORDER BY updated_at DESC LIMIT 1`,
    [userId],
  );
  const row = rows[0];
  if (!row) return null;
  let credentials = row.credentials || {};
  if (tokenNeedsRefresh(credentials)) {
    if (!credentials.refreshToken) return null;
    const refreshed = await refreshYouTubeToken(config, credentials.refreshToken, fetchImpl);
    credentials = tokenCredentials(refreshed, credentials);
    await pool.query('UPDATE platform_connections SET credentials = $2, updated_at = now() WHERE id = $1',
      [row.id, JSON.stringify(credentials)]);
  }
  return credentials;
}

export function createAnalyticsSync(pool, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const youtubeConfig = deps.youtubeConfig;
  const store = deps.store || createAnalyticsStore(pool);

  async function syncYouTube(userId) {
    await store.setSyncState(userId, 'youtube', { status: 'SYNCING' });
    try {
      const credentials = await youtubeCredentials(pool, userId, youtubeConfig, fetchImpl);
      if (!credentials?.accessToken) {
        await store.setSyncState(userId, 'youtube', { status: 'RECONNECT_REQUIRED', lastError: 'No usable YouTube credentials.' });
        return { ok: false, code: 'RECONNECT_REQUIRED', posts: 0 };
      }
      const videoIds = await ownedYouTubeVideoIds(pool, userId);
      const snapshot = await fetchChannelSnapshot(credentials.accessToken, fetchImpl).catch(() => null);
      if (snapshot) await store.upsertAccountSnapshot(userId, 'youtube', snapshot);
      const metrics = videoIds.length ? await fetchVideoMetrics(credentials.accessToken, videoIds, fetchImpl) : [];
      const written = await store.upsertPostMetrics(userId, 'youtube', metrics);
      await store.setSyncState(userId, 'youtube', { status: 'OK', touchSyncedAt: true });
      return { ok: true, posts: written, videos: metrics.length, account: !!snapshot };
    } catch (error) {
      // A rate limit is transient and keeps the previous data valid; the
      // scheduler's own backoff decides when to try again.
      const code = error?.code || 'ERROR';
      const status = code === 'RATE_LIMITED' ? 'RATE_LIMITED'
        : code === 'RECONNECT_REQUIRED' ? 'RECONNECT_REQUIRED' : 'ERROR';
      await store.setSyncState(userId, 'youtube', {
        status, lastError: error instanceof Error ? error.message.slice(0, 300) : 'unknown',
      });
      return { ok: false, code, retryable: !!error?.retryable, posts: 0 };
    }
  }

  const localStats = deps.localStats || createLocalStats(pool);

  // Facebook and Instagram share one Meta connection, so they sync together
  // and a token failure is reported once rather than twice.
  async function syncMeta(userId, since) {
    const results = {};
    const meta = await metaConnection(pool, userId);
    if (!meta?.pageToken) {
      for (const platform of ['facebook', 'instagram']) {
        await store.setSyncState(userId, platform, { status: 'RECONNECT_REQUIRED', lastError: 'No Meta page credentials.' });
        results[platform] = { ok: false, code: 'RECONNECT_REQUIRED', posts: 0 };
      }
      return results;
    }

    for (const platform of ['facebook', 'instagram']) {
      await store.setSyncState(userId, platform, { status: 'SYNCING' });
      try {
        const ids = await localStats.successfulPostIds(userId, platform, since);
        const snapshot = platform === 'facebook'
          ? await fetchFacebookPageSnapshot(meta.pageId, meta.pageToken, fetchImpl).catch(() => null)
          : (meta.igUserId ? await fetchInstagramAccountSnapshot(meta.igUserId, meta.pageToken, fetchImpl).catch(() => null) : null);
        if (snapshot) await store.upsertAccountSnapshot(userId, platform, snapshot);
        const metrics = ids.length
          ? (platform === 'facebook'
            ? await fetchFacebookPostMetrics(ids, meta.pageToken, fetchImpl)
            : await fetchInstagramMediaMetrics(ids, meta.pageToken, fetchImpl))
          : [];
        const written = await store.upsertPostMetrics(userId, platform, metrics);
        await store.setSyncState(userId, platform, { status: 'OK', touchSyncedAt: true });
        results[platform] = { ok: true, posts: written, account: !!snapshot };
      } catch (error) {
        const code = error?.code || 'ERROR';
        const status = ['RATE_LIMITED', 'RECONNECT_REQUIRED', 'PERMISSION_REQUIRED'].includes(code) ? code : 'ERROR';
        await store.setSyncState(userId, platform, {
          status: status === 'PERMISSION_REQUIRED' ? 'ERROR' : status,
          lastError: error instanceof Error ? error.message.slice(0, 300) : 'unknown',
        });
        results[platform] = { ok: false, code, retryable: !!error?.retryable, posts: 0 };
      }
    }
    return results;
  }

  // LinkedIn never reaches the network: the provider refuses member analytics,
  // so the state records why and the dashboard falls back to local data.
  async function syncLinkedIn(userId, since) {
    const ids = await localStats.successfulPostIds(userId, 'linkedin', since);
    const metrics = await fetchLinkedInPostMetrics(ids);
    if (metrics.length) await store.upsertPostMetrics(userId, 'linkedin', metrics);
    await store.setSyncState(userId, 'linkedin', {
      status: 'ERROR', lastError: 'PROVIDER_APPROVAL_REQUIRED', touchSyncedAt: true,
    });
    return { ok: false, code: 'PROVIDER_APPROVAL_REQUIRED', posts: metrics.length };
  }

  async function syncAll(userId, { days = 90 } = {}) {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const meta = await syncMeta(userId, since);
    const linkedin = await syncLinkedIn(userId, since);
    return { ...meta, linkedin };
  }

  return { syncYouTube, syncMeta, syncLinkedIn, syncAll, store };
}
