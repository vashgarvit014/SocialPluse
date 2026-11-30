// Report assembly. Builds a structured report object from already-computed
// analytics; it performs no provider calls and invents no values.

export const REPORT_PERIODS = { weekly: 7, monthly: 30 };

export function buildReport({ period = 'monthly', days, overview, generatedAt = new Date().toISOString() }) {
  const windowDays = days || REPORT_PERIODS[period] || 30;
  const kpis = overview?.kpis || {};
  const posts = overview?.posts || [];
  const measured = posts.filter((p) => p.engagement !== null && p.engagement !== undefined);
  const top = [...measured].sort((a, b) => (b.engagement ?? 0) - (a.engagement ?? 0)).slice(0, 5);

  return {
    period, windowDays, generatedAt,
    summary: {
      publishedPosts: kpis.publishedPosts ?? null,
      engagement: kpis.engagement ?? null,
      followers: kpis.followers ?? null,
      // Stated rather than silently omitted, so a reader knows the gap exists.
      unavailable: ['reach', 'impressions'].filter((k) => kpis[k] === null || kpis[k] === undefined),
    },
    platforms: overview?.platformTotals || [],
    topPosts: top.map((p) => ({ platform: p.platform, id: p.id, title: p.title, engagement: p.engagement, publishedAt: p.publishedAt })),
    audience: overview?.audience || [],
    contentTypes: overview?.contentTypes || [],
    bestTime: overview?.bestTime || { sufficient: false },
    hashtags: overview?.hashtags || { sufficient: false },
    insights: overview?.insights || { sufficient: false, insights: [] },
  };
}

function csvCell(value) {
  if (value === null || value === undefined) return 'Not available';
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// Unavailable metrics export as "Not available", never as an empty cell that a
// spreadsheet would read as zero.
export function reportToCsv(report) {
  const lines = [
    ['SocialPulse analytics report'],
    ['Period', report.period, `${report.windowDays} days`],
    ['Generated', report.generatedAt],
    [],
    ['Platform', 'Posts', 'Measured posts', 'Avg engagement', 'Followers'],
    ...report.platforms.map((p) => [p.platform, p.posts, p.measuredPosts, p.avgEngagement, p.followers]),
    [],
    ['Top posts'],
    ['Platform', 'Published', 'Engagement', 'Title'],
    ...report.topPosts.map((p) => [p.platform, p.publishedAt, p.engagement, p.title]),
  ];
  return lines.map((row) => (Array.isArray(row) ? row.map(csvCell).join(',') : '')).join('\n');
}
