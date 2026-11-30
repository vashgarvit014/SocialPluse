import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchChannelSnapshot, fetchVideoMetrics } from '../packages/analytics/youtube.mjs';
import { createAnalyticsSync } from '../packages/analytics/sync.mjs';

const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const err = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('video statistics are read as numbers, and hidden counts stay null not zero', async () => {
  const rows = await fetchVideoMetrics('tok', ['vid1'], async (url, init) => {
    assert.equal(init.headers.authorization, 'Bearer tok');
    assert.match(String(url), /part=snippet,statistics,status/);
    return ok({ items: [{ id: 'vid1', snippet: { title: 'Launch', publishedAt: '2026-11-01T10:00:00Z' },
      statistics: { viewCount: '1234', likeCount: '56' }, status: { privacyStatus: 'public' } }] });
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].views, 1234);
  assert.equal(rows[0].likes, 56);
  assert.equal(rows[0].comments, null, 'an absent commentCount must be unavailable, not 0');
  assert.equal(rows[0].availability, 'AVAILABLE');
  // YouTube exposes none of these; they must never be fabricated.
  for (const k of ['shares', 'reach', 'impressions']) assert.equal(rows[0][k], null);
});

test('a deleted or missing video is reported, never silently dropped', async () => {
  const rows = await fetchVideoMetrics('tok', ['gone1', 'live1'], async () => ok({
    items: [{ id: 'live1', snippet: { title: 'Live' }, statistics: { viewCount: '5' }, status: { privacyStatus: 'public' } }],
  }));
  assert.equal(rows.length, 2, 'both ids must come back');
  assert.equal(rows.find((r) => r.platformPostId === 'gone1').availability, 'NOT_FOUND');
  assert.equal(rows.find((r) => r.platformPostId === 'live1').views, 5);
});

test('a private video is marked private rather than treated as missing', async () => {
  const rows = await fetchVideoMetrics('tok', ['p1'], async () => ok({
    items: [{ id: 'p1', snippet: { title: 'Draft' }, statistics: { viewCount: '0' }, status: { privacyStatus: 'private' } }],
  }));
  assert.equal(rows[0].availability, 'PRIVATE');
  assert.equal(rows[0].views, 0, 'a real zero from the provider is still zero');
});

test('provider failures are classified so the caller can retry or stop', async () => {
  const cases = [
    [401, { error: { message: 'Invalid Credentials' } }, 'RECONNECT_REQUIRED', false],
    [403, { error: { errors: [{ reason: 'quotaExceeded' }], message: 'quota' } }, 'RATE_LIMITED', true],
    [403, { error: { errors: [{ reason: 'forbidden' }], message: 'no' } }, 'FORBIDDEN', false],
    [429, {}, 'RATE_LIMITED', true],
    [503, {}, 'PROVIDER_UNAVAILABLE', true],
  ];
  for (const [status, body, code, retryable] of cases) {
    await assert.rejects(
      () => fetchVideoMetrics('tok', ['v'], async () => err(status, body)),
      (e) => e.code === code && e.retryable === retryable,
      `status ${status} must map to ${code}`,
    );
  }
});

test('a hidden subscriber count is unavailable, and a real one is read', async () => {
  const hidden = await fetchChannelSnapshot('tok', async () => ok({ items: [{ id: 'UC1', snippet: { title: 'Dev Square' },
    statistics: { hiddenSubscriberCount: true, subscriberCount: '0', viewCount: '900' } }] }));
  assert.equal(hidden.subscribers, null, 'hidden must not render as 0 subscribers');
  assert.equal(hidden.views, 900);

  const shown = await fetchChannelSnapshot('tok', async () => ok({ items: [{ id: 'UC1', snippet: { title: 'Dev Square' },
    statistics: { hiddenSubscriberCount: false, subscriberCount: '42', viewCount: '900' } }] }));
  assert.equal(shown.subscribers, 42);
});

// --- sync orchestration ---------------------------------------------------
function syncPool({ connection, videoIds = [], userId = 'user-1' }) {
  const calls = { upserts: [], states: [] };
  const pool = {
    async query(sql, args = []) {
      if (sql.includes('FROM platform_connections')) return { rows: connection ? [{ id: 'c1', credentials: connection }] : [] };
      if (sql.includes('FROM youtube_upload_sessions')) {
        assert.equal(args[0], userId, 'video ids must be scoped to the requesting user');
        return { rows: videoIds.map((v) => ({ provider_video_id: v })) };
      }
      if (sql.includes('UPDATE platform_connections')) return { rowCount: 1 };
      throw new Error('unexpected sql: ' + sql.slice(0, 50));
    },
  };
  const store = {
    upsertPostMetrics: async (_u, _p, rows) => { calls.upserts.push(rows); return rows.length; },
    upsertAccountSnapshot: async () => true,
    setSyncState: async (_u, _p, s) => { calls.states.push(s.status); },
  };
  return { pool, store, calls };
}

const live = { accessToken: 'tok', refreshToken: 'r', expiresAt: new Date(Date.now() + 3600_000).toISOString() };

test('a successful sync records OK and writes one row per owned video', async () => {
  const { pool, store, calls } = syncPool({ connection: live, videoIds: ['v1', 'v2'] });
  const sync = createAnalyticsSync(pool, { store, youtubeConfig: {}, fetchImpl: async (url) => (
    String(url).includes('/channels') ? ok({ items: [{ id: 'UC1', snippet: {}, statistics: { subscriberCount: '10', viewCount: '99' } }] })
      : ok({ items: [{ id: 'v1', snippet: { title: 'A' }, statistics: { viewCount: '3' }, status: { privacyStatus: 'public' } },
                     { id: 'v2', snippet: { title: 'B' }, statistics: { viewCount: '4' }, status: { privacyStatus: 'public' } }] })
  ) });
  const result = await sync.syncYouTube('user-1');
  assert.equal(result.ok, true);
  assert.equal(result.videos, 2);
  assert.deepEqual(calls.states, ['SYNCING', 'OK']);
});

test('a missing connection asks for reconnect instead of erroring out', async () => {
  const { pool, store, calls } = syncPool({ connection: null });
  const sync = createAnalyticsSync(pool, { store, youtubeConfig: {}, fetchImpl: async () => { throw new Error('must not call the provider'); } });
  const result = await sync.syncYouTube('user-1');
  assert.equal(result.code, 'RECONNECT_REQUIRED');
  assert.deepEqual(calls.states, ['SYNCING', 'RECONNECT_REQUIRED']);
});

test('a rate limit is recorded as retryable without discarding prior data', async () => {
  const { pool, store, calls } = syncPool({ connection: live, videoIds: ['v1'] });
  const sync = createAnalyticsSync(pool, { store, youtubeConfig: {}, fetchImpl: async (url) => (
    String(url).includes('/channels') ? ok({ items: [] }) : err(429, {})
  ) });
  const result = await sync.syncYouTube('user-1');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'RATE_LIMITED');
  assert.equal(result.retryable, true);
  assert.deepEqual(calls.states, ['SYNCING', 'RATE_LIMITED']);
  assert.deepEqual(calls.upserts, [], 'nothing is written when the fetch failed');
});
