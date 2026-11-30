import { createAnalyticsStore } from './store.mjs';
import { createLocalStats, hashtagStats, contentTypeStats, bestTime } from './local-stats.mjs';
import { buildInsights } from './insights.mjs';
import { LINKEDIN_READINESS } from './linkedin.mjs';

export const ANALYTICS_PLATFORMS = ['facebook', 'instagram', 'linkedin'];

// Readiness is stated from what the live APIs actually returned when probed,
// not from what the documentation promises.
export function platformReadiness(connected = {}) {
  return [
    {
      platform: 'facebook',
      state: connected.facebook ? 'AVAILABLE' : 'DISCONNECTED',
      label: connected.facebook ? 'Connected — analytics available' : 'Connect this platform to see analytics.',
      detail: 'Post likes, comments and shares plus Page followers. Reach and impressions need the read_insights permission.',
      unavailable: ['reach', 'impressions', 'clicks'],
    },
    {
      platform: 'instagram',
      state: connected.instagram ? 'PERMISSION_REQUIRED' : 'DISCONNECTED',
      label: connected.instagram ? 'Connected — additional analytics permission required' : 'Connect this platform to see analytics.',
      detail: 'Likes and comments are available. Reach, impressions and saves need instagram_manage_insights, which Meta App Review must approve.',
      unavailable: ['reach', 'impressions', 'saves', 'shares'],
    },
    { ...LINKEDIN_READINESS, state: connected.linkedin ? LINKEDIN_READINESS.state : 'DISCONNECTED', unavailable: ['reach', 'impressions', 'likes', 'comments', 'shares'] },
  ];
}

const sumOrNull = (rows, key) => {
  const usable = rows.filter((r) => r[key] !== null && r[key] !== undefined);
  return usable.length ? usable.reduce((t, r) => t + Number(r[key]), 0) : null;
};
const avgOrNull = (rows, key) => {
  const usable = rows.filter((r) => r[key] !== null && r[key] !== undefined);
  return usable.length ? Number((usable.reduce((t, r) => t + Number(r[key]), 0) / usable.length).toFixed(2)) : null;
};
const changePct = (current, previous) => {
  if (current === null || previous === null || previous === 0) return null;
  return Number((((current - previous) / previous) * 100).toFixed(1));
};

export function createOverviewBuilder(pool) {
  const store = createAnalyticsStore(pool);
  const local = createLocalStats(pool);

  return async function overview(userId, { days = 30, platforms = ANALYTICS_PLATFORMS } = {}) {
    const selected = platforms.filter((p) => ANALYTICS_PLATFORMS.includes(p));
    const now = Date.now();
    const since = new Date(now - days * 86_400_000).toISOString();
    // Equal-length preceding window, so "vs previous period" compares like
    // with like rather than against all history.
    const prevSince = new Date(now - days * 2 * 86_400_000).toISOString();

    const [publishing, cadence, syncState] = await Promise.all([
      local.publishingSummary(userId, since, selected),
      local.publishingCadence(userId, since, selected),
      store.getSyncState(userId),
    ]);

    const perPlatform = await Promise.all(selected.map(async (platform) => ({
      platform,
      posts: await store.latestPostMetrics(userId, platform, since),
      previous: await store.latestPostMetrics(userId, platform, prevSince),
      snapshots: await store.accountSnapshots(userId, platform, since),
    })));

    const posts = perPlatform.flatMap(({ platform, posts: rows }) => rows.map((r) => ({
      platform,
      id: r.platform_post_id,
      title: r.title,
      publishedAt: r.published_at,
      contentType: r.content_type || 'post',
      permalink: r.permalink,
      availability: r.availability,
      views: r.views === null ? null : Number(r.views),
      likes: r.likes === null ? null : Number(r.likes),
      comments: r.comments === null ? null : Number(r.comments),
      shares: r.shares === null ? null : Number(r.shares),
      saves: r.saves === null ? null : Number(r.saves),
      reach: r.reach === null ? null : Number(r.reach),
      impressions: r.impressions === null ? null : Number(r.impressions),
      engagement: r.engagement === null ? null : Number(r.engagement),
    })));

    const platformTotals = perPlatform.map(({ platform, posts: rows, snapshots }) => {
      const mapped = rows.map((r) => ({ engagement: r.engagement === null ? null : Number(r.engagement) }));
      const measured = mapped.filter((r) => r.engagement !== null);
      const latest = snapshots[snapshots.length - 1] || null;
      const summary = publishing.find((p) => p.platform === platform);
      return {
        platform,
        posts: rows.length,
        measuredPosts: measured.length,
        engagement: sumOrNull(mapped, 'engagement'),
        avgEngagement: avgOrNull(mapped, 'engagement'),
        followers: latest?.followers === null || latest?.followers === undefined ? null : Number(latest.followers),
        // Never normalised across providers: reach means different things on
        // each and none of them currently return it.
        reach: sumOrNull(rows, 'reach'),
        impressions: sumOrNull(rows, 'impressions'),
        publishedAttempts: summary?.attempts ?? 0,
        successRate: summary?.successRate ?? null,
      };
    });

    const previousPosts = perPlatform.flatMap(({ posts: rows, previous }) => {
      const ids = new Set(rows.map((r) => r.platform_post_id));
      return previous.filter((r) => !ids.has(r.platform_post_id));
    });

    const engagementNow = sumOrNull(posts, 'engagement');
    const engagementPrev = sumOrNull(previousPosts.map((r) => ({ engagement: r.engagement === null ? null : Number(r.engagement) })), 'engagement');
    const followersNow = sumOrNull(platformTotals, 'followers');

    const contentTypes = contentTypeStats(posts);
    const tags = hashtagStats(posts);
    const timing = bestTime(cadence);
    const audience = perPlatform.flatMap(({ platform, snapshots }) => snapshots.map((s) => ({
      platform, date: s.captured_date,
      followers: s.followers === null ? null : Number(s.followers),
    })));

    const insights = buildInsights({
      posts, platformTotals, contentTypes, hashtags: tags, audience,
      previous: { engagement: engagementPrev },
    });

    return {
      days,
      platforms: selected,
      syncState,
      kpis: {
        engagement: engagementNow,
        engagementChange: changePct(engagementNow, engagementPrev),
        // Engagement rate needs reach or impressions as a denominator, and no
        // connected provider returns either. Reporting a rate from follower
        // counts would be a different metric wearing the same name.
        engagementRate: null,
        followers: followersNow,
        publishedPosts: publishing.reduce((t, p) => t + p.succeeded, 0),
        publishAttempts: publishing.reduce((t, p) => t + p.attempts, 0),
        reach: sumOrNull(posts, 'reach'),
        impressions: sumOrNull(posts, 'impressions'),
      },
      publishing,
      platformTotals,
      posts,
      audience,
      contentTypes,
      hashtags: tags,
      bestTime: timing,
      insights,
    };
  };
}
