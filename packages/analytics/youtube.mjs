// YouTube analytics adapter. Uses only the scopes already granted
// (youtube.readonly covers videos.list and channels.list); watch time and
// average view duration need yt-analytics.readonly and are deliberately out of
// scope here, so nothing about the working upload flow changes.

const API_ROOT = 'https://www.googleapis.com/youtube/v3';
const BATCH = 50; // videos.list accepts up to 50 ids per call.

export const YOUTUBE_UNAVAILABLE_METRICS = ['reach', 'impressions', 'shares', 'watchTime', 'averageViewDuration'];

function classify(status, body) {
  if (status === 401) return { code: 'RECONNECT_REQUIRED', retryable: false };
  if (status === 403) {
    const reason = body?.error?.errors?.[0]?.reason || '';
    if (['quotaExceeded', 'rateLimitExceeded', 'userRateLimitExceeded'].includes(reason)) {
      return { code: 'RATE_LIMITED', retryable: true };
    }
    return { code: 'FORBIDDEN', retryable: false };
  }
  if (status === 429) return { code: 'RATE_LIMITED', retryable: true };
  if (status >= 500) return { code: 'PROVIDER_UNAVAILABLE', retryable: true };
  return { code: 'PROVIDER_ERROR', retryable: false };
}

async function call(url, accessToken, fetchImpl) {
  const response = await fetchImpl(url, { headers: { authorization: `Bearer ${accessToken}` } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const { code, retryable } = classify(response.status, body);
    const error = new Error(body?.error?.message || `YouTube request failed (${response.status}).`);
    error.code = code;
    error.status = response.status;
    error.retryable = retryable;
    throw error;
  }
  return body;
}

// statistics counts arrive as strings and can be absent entirely when the
// owner hides them. Absent must stay null, never 0, or the UI would report a
// hidden like count as zero likes.
function toCount(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export async function fetchChannelSnapshot(accessToken, fetchImpl = fetch) {
  const url = `${API_ROOT}/channels?part=snippet,statistics&mine=true`;
  const data = await call(url, accessToken, fetchImpl);
  const channel = (Array.isArray(data.items) ? data.items : [])[0];
  if (!channel) return null;
  const stats = channel.statistics || {};
  return {
    accountId: String(channel.id || ''),
    name: channel.snippet?.title || 'YouTube Channel',
    // hiddenSubscriberCount means the owner hid it: report unavailable.
    subscribers: stats.hiddenSubscriberCount ? null : toCount(stats.subscriberCount),
    views: toCount(stats.viewCount),
    videoCount: toCount(stats.videoCount),
    raw: stats,
  };
}

// Returns one entry per requested id. Ids YouTube omits are reported
// NOT_FOUND rather than dropped, so a deleted or rejected video stays visible
// in the dashboard instead of silently disappearing.
export async function fetchVideoMetrics(accessToken, videoIds, fetchImpl = fetch) {
  const ids = [...new Set((videoIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
  if (!ids.length) return [];
  const results = [];
  for (let offset = 0; offset < ids.length; offset += BATCH) {
    const slice = ids.slice(offset, offset + BATCH);
    const url = `${API_ROOT}/videos?part=snippet,statistics,status&id=${slice.map(encodeURIComponent).join(',')}`;
    const data = await call(url, accessToken, fetchImpl);
    const byId = new Map((Array.isArray(data.items) ? data.items : []).map((item) => [item.id, item]));
    for (const id of slice) {
      const item = byId.get(id);
      if (!item) {
        results.push({ platformPostId: id, availability: 'NOT_FOUND', views: null, likes: null, comments: null, raw: {} });
        continue;
      }
      const stats = item.statistics || {};
      results.push({
        platformPostId: id,
        availability: item.status?.privacyStatus === 'private' ? 'PRIVATE' : 'AVAILABLE',
        title: item.snippet?.title || '',
        publishedAt: item.snippet?.publishedAt || null,
        views: toCount(stats.viewCount),
        likes: toCount(stats.likeCount),
        comments: toCount(stats.commentCount),
        // YouTube exposes none of these; stored as null so "Not available"
        // is shown rather than a fabricated zero.
        shares: null, reach: null, impressions: null,
        raw: { statistics: stats, privacyStatus: item.status?.privacyStatus || null },
      });
    }
  }
  return results;
}
