import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchFacebookPageSnapshot, fetchFacebookPostMetrics,
  fetchInstagramAccountSnapshot, fetchInstagramMediaMetrics,
} from '../packages/analytics/meta.mjs';
import { hashtagStats, contentTypeStats, bestTime } from '../packages/analytics/local-stats.mjs';

const ok = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
const gerr = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json' } });

test('facebook post engagement is read, and tokens never appear in the path', async () => {
  const rows = await fetchFacebookPostMetrics(['p1'], 'PAGE_TOKEN', async (url) => {
    assert.match(String(url), /likes\.summary\(true\)/);
    assert.match(String(url), /access_token=PAGE_TOKEN/, 'graph requires it as a query param');
    return ok({ likes: { summary: { total_count: 12 } }, comments: { summary: { total_count: 3 } },
      shares: { count: 2 }, created_time: '2026-11-21T10:00:00+0000', message: 'Hello #ai', permalink_url: 'https://fb/p1' });
  });
  assert.equal(rows[0].likes, 12);
  assert.equal(rows[0].comments, 3);
  assert.equal(rows[0].shares, 2);
  assert.equal(rows[0].engagement, 17);
  // Verified against the live API: these need read_insights, which is not granted.
  for (const k of ['reach', 'impressions', 'views', 'clicks']) assert.equal(rows[0][k], null);
});

test('an absent shares field means zero shares, not an unavailable metric', async () => {
  const rows = await fetchFacebookPostMetrics(['p1'], 't', async () => ok({
    likes: { summary: { total_count: 0 } }, comments: { summary: { total_count: 0 } },
  }));
  assert.equal(rows[0].shares, 0);
  assert.equal(rows[0].engagement, 0, 'a genuinely unengaged post is 0, not null');
});

test('instagram media returns likes and comments but never fabricates insights', async () => {
  const rows = await fetchInstagramMediaMetrics(['m1'], 't', async () => ok({
    like_count: 1, comments_count: 0, media_type: 'CAROUSEL_ALBUM', media_product_type: 'FEED',
    timestamp: '2026-11-21T09:00:00+0000', caption: 'launch #ai #product', permalink: 'https://ig/m1',
  }));
  assert.equal(rows[0].likes, 1);
  assert.equal(rows[0].engagement, 1);
  assert.equal(rows[0].contentType, 'feed');
  for (const k of ['reach', 'impressions', 'saves', 'shares']) {
    assert.equal(rows[0][k], null, `${k} needs instagram_manage_insights`);
  }
});

test('permission, token and rate-limit failures are told apart', async () => {
  const cases = [
    [400, { code: 10, message: 'no permission' }, 'PERMISSION_REQUIRED', false],
    [400, { code: 190, message: 'token expired' }, 'RECONNECT_REQUIRED', false],
    [400, { code: 4, message: 'rate limit' }, 'RATE_LIMITED', true],
    [500, { code: 1, message: 'oops' }, 'PROVIDER_UNAVAILABLE', true],
  ];
  for (const [status, error, code, retryable] of cases) {
    await assert.rejects(
      () => fetchFacebookPageSnapshot('pg', 't', async () => gerr(status, error)),
      (e) => e.code === code && e.retryable === retryable,
      `graph code ${error.code} must map to ${code}`,
    );
  }
});

test('one broken post does not abort a sync, but a rate limit does', async () => {
  const mixed = await fetchFacebookPostMetrics(['good', 'gone'], 't', async (url) => (
    String(url).includes('gone') ? gerr(404, { code: 803, message: 'does not exist' })
      : ok({ likes: { summary: { total_count: 1 } }, comments: { summary: { total_count: 0 } } })
  ));
  assert.equal(mixed.length, 2);
  assert.equal(mixed.find((r) => r.platformPostId === 'gone').availability, 'NOT_FOUND');

  await assert.rejects(
    () => fetchFacebookPostMetrics(['a', 'b'], 't', async () => gerr(400, { code: 4, message: 'limit' })),
    (e) => e.code === 'RATE_LIMITED',
    'a rate limit must stop the loop rather than burn the remaining quota',
  );
});

test('page and instagram follower counts are read, absent stays null', async () => {
  const page = await fetchFacebookPageSnapshot('pg1', 't', async () => ok({ name: 'SocialPulse', followers_count: 0, fan_count: 0 }));
  assert.equal(page.followers, 0, 'a real zero follower count is zero');
  const legacy = await fetchFacebookPageSnapshot('pg1', 't', async () => ok({ name: 'P', fan_count: 7 }));
  assert.equal(legacy.followers, 7, 'falls back to fan_count');
  const missing = await fetchFacebookPageSnapshot('pg1', 't', async () => ok({ name: 'P' }));
  assert.equal(missing.followers, null);
  const ig = await fetchInstagramAccountSnapshot('ig1', 't', async () => ok({ username: 'dotstark', followers_count: 42 }));
  assert.equal(ig.followers, 42);
  assert.equal(ig.name, '@dotstark');
});

// --- thresholds: the guards against inventing insights from tiny samples ---
test('hashtag stats stay insufficient until a tag is used enough times', () => {
  const few = hashtagStats([{ title: 'a #ai', platform: 'facebook', engagement: 10 }]);
  assert.equal(few.sufficient, false);
  const many = hashtagStats([
    { title: '#ai one', platform: 'facebook', engagement: 10 },
    { title: '#ai two', platform: 'facebook', engagement: 20 },
    { title: '#ai three', platform: 'instagram', engagement: 30 },
  ]);
  assert.equal(many.sufficient, true);
  assert.equal(many.ranked[0].tag, '#ai');
  assert.equal(many.ranked[0].avgEngagement, 20);
  assert.deepEqual(many.ranked[0].platforms.sort(), ['facebook', 'instagram']);
});

test('content types below the threshold report no average rather than a weak one', () => {
  const stats = contentTypeStats([
    { contentType: 'reels', engagement: 5 }, { contentType: 'reels', engagement: 7 },
    { contentType: 'feed', engagement: 1 }, { contentType: 'feed', engagement: 2 }, { contentType: 'feed', engagement: 3 },
  ]);
  const reels = stats.find((s) => s.type === 'reels');
  const feed = stats.find((s) => s.type === 'feed');
  assert.equal(reels.avgEngagement, null, '2 posts is too few to average');
  assert.equal(reels.sufficient, false);
  assert.equal(feed.avgEngagement, 2);
  assert.equal(feed.sufficient, true);
});

test('best time refuses to recommend from a small sample', () => {
  const thin = bestTime([{ platform: 'facebook', dow: 2, hour: 10, posts: 3 }]);
  assert.equal(thin.sufficient, false);
  assert.equal(thin.required, 20);
  const rich = bestTime([
    { platform: 'facebook', dow: 2, hour: 10, posts: 15 },
    { platform: 'facebook', dow: 4, hour: 18, posts: 9 },
  ]);
  assert.equal(rich.sufficient, true);
  assert.equal(rich.slots[0].hour, 10, 'the densest slot wins');
});

// --- insights, reports and the unavailability contract --------------------
const { buildInsights } = await import('../packages/analytics/insights.mjs');
const { buildReport, reportToCsv } = await import('../packages/analytics/reports.mjs');
const { platformReadiness } = await import('../packages/analytics/overview.mjs');

const posts = (n, platform, engagement) => Array.from({ length: n }, (_, i) => ({ platform, engagement, title: `p${i}` }));

test('insights stay silent below the evidence threshold', () => {
  const thin = buildInsights({ posts: posts(2, 'facebook', 5) });
  assert.equal(thin.sufficient, false);
  assert.match(thin.reason, /2 posts/);
  assert.deepEqual(thin.insights, []);
});

test('a platform comparison is only drawn when both sides have a sample', () => {
  const result = buildInsights({
    posts: [...posts(3, 'instagram', 30), ...posts(3, 'facebook', 10)],
    platformTotals: [
      { platform: 'instagram', measuredPosts: 3, avgEngagement: 30 },
      { platform: 'facebook', measuredPosts: 3, avgEngagement: 10 },
      { platform: 'linkedin', measuredPosts: 1, avgEngagement: 99 },
    ],
  });
  assert.equal(result.sufficient, true);
  const platform = result.insights.find((i) => i.kind === 'platform');
  assert.match(platform.text, /instagram/);
  assert.ok(!platform.text.includes('linkedin'), 'a 1-post platform must not be compared');
});

test('insights never claim causation for hashtags', () => {
  const result = buildInsights({
    posts: posts(6, 'facebook', 10),
    hashtags: { sufficient: true, ranked: [{ tag: '#ai', uses: 4, avgEngagement: 40, platforms: ['facebook'] }], mostUsed: [] },
  });
  const tag = result.insights.find((i) => i.kind === 'hashtag');
  assert.match(tag.text, /showed higher average engagement/);
  assert.ok(!/caused|because|drives/i.test(tag.text));
});

test('every insight carries the evidence it was derived from', () => {
  const result = buildInsights({
    posts: posts(6, 'facebook', 10),
    platformTotals: [{ platform: 'facebook', measuredPosts: 6, avgEngagement: 10 }, { platform: 'instagram', measuredPosts: 3, avgEngagement: 2 }],
    previous: { engagement: 20 },
  });
  for (const i of result.insights) {
    assert.ok(i.evidence && Object.keys(i.evidence).length, `${i.kind} must cite evidence`);
  }
});

test('readiness reports disconnected and restricted states distinctly', () => {
  const none = platformReadiness({});
  assert.equal(none.find((p) => p.platform === 'facebook').state, 'DISCONNECTED');
  const live = platformReadiness({ facebook: true, instagram: true, linkedin: true });
  assert.equal(live.find((p) => p.platform === 'facebook').state, 'AVAILABLE');
  assert.equal(live.find((p) => p.platform === 'instagram').state, 'PERMISSION_REQUIRED');
  assert.equal(live.find((p) => p.platform === 'linkedin').state, 'PROVIDER_APPROVAL_REQUIRED');
});

test('CSV export writes "Not available" rather than a blank that reads as zero', () => {
  const report = buildReport({ period: 'weekly', days: 7, overview: {
    kpis: { publishedPosts: 3, engagement: 12, followers: null, reach: null, impressions: null },
    posts: [{ platform: 'facebook', id: 'p1', title: 'Hello, world', engagement: 12, publishedAt: '2026-11-21T10:00:00Z' }],
    platformTotals: [{ platform: 'facebook', posts: 1, measuredPosts: 1, avgEngagement: 12, followers: null }],
  } });
  assert.deepEqual(report.summary.unavailable, ['reach', 'impressions']);
  const csv = reportToCsv(report);
  assert.match(csv, /Not available/);
  assert.match(csv, /"Hello, world"/, 'a comma in a title must be quoted');
});
