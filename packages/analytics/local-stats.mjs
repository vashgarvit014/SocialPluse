// Layer 1: what SocialPulse itself knows about publishing. Derived entirely
// from publish_attempts — never presented as provider engagement, because a
// successful publish says nothing about how a post performed.

const PLATFORMS = ['facebook', 'instagram', 'linkedin'];

export function createLocalStats(pool) {
  return {
    // Volume and reliability per platform. Scoped by user_id on every query.
    async publishingSummary(userId, since, platforms = PLATFORMS) {
      const { rows } = await pool.query(
        `SELECT platform,
                count(*)::int                                        AS attempts,
                count(*) FILTER (WHERE status = 'SUCCESS')::int       AS succeeded,
                count(*) FILTER (WHERE status <> 'SUCCESS')::int      AS failed,
                count(provider_post_id)::int                          AS with_post_id,
                min(created_at) AS first_at, max(created_at) AS last_at
           FROM publish_attempts
          WHERE user_id = $1 AND created_at >= $2 AND platform = ANY($3)
          GROUP BY platform ORDER BY attempts DESC`,
        [userId, since, platforms],
      );
      return rows.map((r) => ({
        platform: r.platform,
        attempts: r.attempts,
        succeeded: r.succeeded,
        failed: r.failed,
        withPostId: r.with_post_id,
        // Null rather than 100% when nothing was attempted: a rate over zero
        // attempts is undefined, not perfect.
        successRate: r.attempts ? Number(((r.succeeded / r.attempts) * 100).toFixed(1)) : null,
        firstAt: r.first_at, lastAt: r.last_at,
      }));
    },

    // Posting cadence by weekday/hour, for the Best Time module. Returned raw
    // so the caller can apply its own evidence threshold.
    async publishingCadence(userId, since, platforms = PLATFORMS) {
      const { rows } = await pool.query(
        `SELECT platform,
                EXTRACT(DOW  FROM created_at AT TIME ZONE 'UTC')::int AS dow,
                EXTRACT(HOUR FROM created_at AT TIME ZONE 'UTC')::int AS hour,
                count(*)::int AS posts
           FROM publish_attempts
          WHERE user_id = $1 AND created_at >= $2 AND status = 'SUCCESS' AND platform = ANY($3)
          GROUP BY platform, dow, hour`,
        [userId, since, platforms],
      );
      return rows;
    },

    async successfulPostIds(userId, platform, since) {
      const { rows } = await pool.query(
        `SELECT DISTINCT provider_post_id FROM publish_attempts
          WHERE user_id = $1 AND platform = $2 AND created_at >= $3
            AND status = 'SUCCESS' AND provider_post_id IS NOT NULL`,
        [userId, platform, since],
      );
      return rows.map((r) => r.provider_post_id);
    },
  };
}

// Hashtags come from captions SocialPulse stored, so this measures association
// in historical data — never causation, and never a claim about reach.
export function hashtagStats(posts, { minUses = 3 } = {}) {
  const byTag = new Map();
  for (const post of posts) {
    const tags = [...new Set(String(post.title || '').match(/#[\p{L}\p{N}_]+/gu) || [])]
      .map((t) => t.toLowerCase());
    for (const tag of tags) {
      const entry = byTag.get(tag) || { tag, uses: 0, engagementSamples: [], platforms: new Set() };
      entry.uses += 1;
      entry.platforms.add(post.platform);
      if (post.engagement !== null && post.engagement !== undefined) entry.engagementSamples.push(Number(post.engagement));
      byTag.set(tag, entry);
    }
  }
  const all = [...byTag.values()].map((e) => ({
    tag: e.tag, uses: e.uses, platforms: [...e.platforms],
    avgEngagement: e.engagementSamples.length
      ? Number((e.engagementSamples.reduce((t, n) => t + n, 0) / e.engagementSamples.length).toFixed(2))
      : null,
  }));
  const qualified = all.filter((t) => t.uses >= minUses && t.avgEngagement !== null);
  return {
    sufficient: qualified.length > 0,
    mostUsed: all.sort((a, b) => b.uses - a.uses).slice(0, 10),
    ranked: qualified.sort((a, b) => (b.avgEngagement ?? 0) - (a.avgEngagement ?? 0)),
  };
}

// Averages per content type, only where a type has enough posts to mean
// anything. Below the threshold the caller shows an insufficient-data state.
export function contentTypeStats(posts, { minPosts = 3 } = {}) {
  const byType = new Map();
  for (const post of posts) {
    const type = post.contentType || post.content_type || 'post';
    const entry = byType.get(type) || { type, posts: 0, engagement: [] };
    entry.posts += 1;
    if (post.engagement !== null && post.engagement !== undefined) entry.engagement.push(Number(post.engagement));
    byType.set(type, entry);
  }
  return [...byType.values()].map((e) => ({
    type: e.type,
    posts: e.posts,
    avgEngagement: e.engagement.length >= minPosts
      ? Number((e.engagement.reduce((t, n) => t + n, 0) / e.engagement.length).toFixed(2))
      : null,
    sufficient: e.engagement.length >= minPosts,
  })).sort((a, b) => b.posts - a.posts);
}

// Best time needs real volume. With a handful of posts any "best hour" is
// noise, so the threshold is deliberately strict.
export function bestTime(cadence, { minPosts = 20 } = {}) {
  const total = cadence.reduce((t, r) => t + r.posts, 0);
  if (total < minPosts) return { sufficient: false, total, required: minPosts, slots: [] };
  const byPlatform = new Map();
  for (const row of cadence) {
    const best = byPlatform.get(row.platform);
    if (!best || row.posts > best.posts) byPlatform.set(row.platform, row);
  }
  return { sufficient: true, total, required: minPosts, slots: [...byPlatform.values()] };
}
