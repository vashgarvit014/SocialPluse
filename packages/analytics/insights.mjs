// Layer 3: interpretation of Layers 1 and 2. Every insight is computed from
// stored metrics and carries the evidence that produced it, so nothing here is
// generated text that could invent a number.
//
// Nothing in this module touches credentials: it receives aggregates only.

const MIN_POSTS_PER_SIDE = 3;   // comparisons need a real sample on both sides
const MIN_TOTAL_POSTS = 5;      // below this, say nothing at all

function avg(list) {
  const usable = list.filter((n) => n !== null && n !== undefined);
  return usable.length ? usable.reduce((t, n) => t + Number(n), 0) / usable.length : null;
}
const pct = (a, b) => (b === 0 ? null : Number((((a - b) / b) * 100).toFixed(1)));

// Correlation language only. "Posts containing X showed higher engagement" is
// a statement about this dataset, not a causal claim.
export function buildInsights({ posts = [], platformTotals = [], contentTypes = [], hashtags = null, audience = [], previous = null }) {
  const measured = posts.filter((p) => p.engagement !== null && p.engagement !== undefined);
  if (measured.length < MIN_TOTAL_POSTS) {
    return {
      sufficient: false,
      reason: `Only ${measured.length} posts with measured engagement; ${MIN_TOTAL_POSTS} are needed.`,
      insights: [],
    };
  }

  const insights = [];

  // Platform comparison — only between platforms that both have a sample.
  const comparable = platformTotals
    .filter((p) => p.measuredPosts >= MIN_POSTS_PER_SIDE && p.avgEngagement !== null)
    .sort((a, b) => b.avgEngagement - a.avgEngagement);
  if (comparable.length >= 2) {
    const [top, next] = comparable;
    const delta = pct(top.avgEngagement, next.avgEngagement);
    if (delta !== null && Math.abs(delta) >= 10) {
      insights.push({
        kind: 'platform',
        text: `${top.platform} posts averaged ${top.avgEngagement.toFixed(1)} interactions against ${next.avgEngagement.toFixed(1)} on ${next.platform} in this period — ${Math.abs(delta)}% higher.`,
        evidence: { platform: top.platform, posts: top.measuredPosts, comparedWith: next.platform },
      });
    }
  }

  // Content type — both sides must clear the threshold.
  const types = contentTypes.filter((t) => t.sufficient && t.avgEngagement !== null)
    .sort((a, b) => b.avgEngagement - a.avgEngagement);
  if (types.length >= 2) {
    const [best, worst] = [types[0], types[types.length - 1]];
    const delta = pct(best.avgEngagement, worst.avgEngagement);
    if (delta !== null && delta >= 10) {
      insights.push({
        kind: 'content_type',
        text: `${best.type} posts averaged ${delta}% more engagement than ${worst.type} posts across ${best.posts + worst.posts} measured posts.`,
        evidence: { best: best.type, worst: worst.type, posts: best.posts + worst.posts },
      });
    }
  }

  // Hashtags — association, explicitly worded as such.
  if (hashtags?.sufficient && hashtags.ranked.length) {
    const top = hashtags.ranked[0];
    const overall = avg(measured.map((p) => p.engagement));
    if (overall !== null && top.avgEngagement > overall) {
      insights.push({
        kind: 'hashtag',
        text: `Posts containing ${top.tag} showed higher average engagement (${top.avgEngagement}) than the period average (${overall.toFixed(1)}) in this historical dataset.`,
        evidence: { tag: top.tag, uses: top.uses, platforms: top.platforms },
      });
    }
  }

  // Audience direction, only with two real readings.
  const followerSeries = audience.filter((a) => a.followers !== null && a.followers !== undefined);
  if (followerSeries.length >= 2) {
    const first = followerSeries[0].followers;
    const last = followerSeries[followerSeries.length - 1].followers;
    if (last !== first) {
      insights.push({
        kind: 'audience',
        text: `Followers moved from ${first.toLocaleString()} to ${last.toLocaleString()} over the period (${last > first ? '+' : ''}${last - first}).`,
        evidence: { from: first, to: last, readings: followerSeries.length },
      });
    }
  }

  // Period-over-period, only when the previous window had something to compare.
  if (previous?.engagement !== null && previous?.engagement !== undefined && previous.engagement > 0) {
    const current = measured.reduce((t, p) => t + Number(p.engagement), 0);
    const delta = pct(current, previous.engagement);
    if (delta !== null && Math.abs(delta) >= 10) {
      insights.push({
        kind: 'trend',
        text: `Total engagement ${delta > 0 ? 'rose' : 'fell'} ${Math.abs(delta)}% compared with the previous equivalent period.`,
        evidence: { current, previous: previous.engagement },
      });
    }
  }

  return insights.length
    ? { sufficient: true, insights }
    : { sufficient: false, reason: 'No differences large enough to report reliably.', insights: [] };
}
