// Facebook and Instagram analytics adapters.
//
// Scope reality, verified against the live Graph API rather than assumed:
//   pages_read_engagement -> post likes/comments/shares, page followers_count
//   instagram_basic       -> media like_count/comments_count/media_type
//   read_insights                 NOT granted -> no Page reach/impressions
//   instagram_manage_insights     NOT granted -> no IG reach/saves/impressions
// Everything unavailable is stored as null so the UI says "Not available"
// rather than reporting a zero that was never measured.

const GRAPH = 'https://graph.facebook.com/v21.0';

export const META_UNAVAILABLE = {
  facebook: ['reach', 'impressions', 'clicks'],
  instagram: ['reach', 'impressions', 'saves', 'shares'],
};

function classify(status, body) {
  const code = body?.error?.code;
  const sub = body?.error?.error_subcode;
  // 190 is an invalid/expired token; 102 a session problem. Both need the
  // user to reconnect rather than a retry.
  if (code === 190 || code === 102 || status === 401) return { code: 'RECONNECT_REQUIRED', retryable: false };
  // 10 and 200-range are permission refusals: retrying cannot help.
  if (code === 10 || (code >= 200 && code < 300)) return { code: 'PERMISSION_REQUIRED', retryable: false };
  if (code === 4 || code === 17 || code === 32 || code === 613 || sub === 2446079 || status === 429) {
    return { code: 'RATE_LIMITED', retryable: true };
  }
  if (status >= 500) return { code: 'PROVIDER_UNAVAILABLE', retryable: true };
  return { code: 'PROVIDER_ERROR', retryable: false };
}

async function graph(path, token, fetchImpl) {
  const sep = path.includes('?') ? '&' : '?';
  const response = await fetchImpl(`${GRAPH}${path}${sep}access_token=${encodeURIComponent(token)}`);
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.error) {
    const { code, retryable } = classify(response.status, body);
    const error = new Error(body?.error?.message || `Graph request failed (${response.status}).`);
    error.code = code;
    error.status = response.status;
    error.retryable = retryable;
    throw error;
  }
  return body;
}

const num = (v) => (v === undefined || v === null ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
// Sum only the metrics the provider actually returned; all-null stays null so
// an unmeasured post is not reported as zero engagement.
function engagementOf(parts) {
  const present = parts.filter((p) => p !== null && p !== undefined);
  return present.length ? present.reduce((t, n) => t + n, 0) : null;
}

export async function fetchFacebookPageSnapshot(pageId, pageToken, fetchImpl = fetch) {
  const data = await graph(`/${encodeURIComponent(pageId)}?fields=name,followers_count,fan_count`, pageToken, fetchImpl);
  return {
    accountId: String(pageId),
    name: data.name || 'Facebook Page',
    // followers_count is the modern field; fan_count is the legacy likes count.
    followers: num(data.followers_count) ?? num(data.fan_count),
    raw: { followers_count: data.followers_count ?? null, fan_count: data.fan_count ?? null },
  };
}

export async function fetchFacebookPostMetrics(postIds, pageToken, fetchImpl = fetch) {
  const out = [];
  for (const id of [...new Set((postIds || []).filter(Boolean))]) {
    try {
      const fields = 'likes.summary(true),comments.summary(true),shares,created_time,message,permalink_url';
      const d = await graph(`/${encodeURIComponent(id)}?fields=${fields}`, pageToken, fetchImpl);
      const likes = num(d.likes?.summary?.total_count);
      const comments = num(d.comments?.summary?.total_count);
      // `shares` is omitted entirely when a post has none, which is not the
      // same as the provider withholding the metric; treat absent as 0 here.
      const shares = d.shares ? num(d.shares.count) : 0;
      out.push({
        platformPostId: id, availability: 'AVAILABLE',
        title: (d.message || '').slice(0, 300) || null,
        publishedAt: d.created_time || null,
        permalink: d.permalink_url || null,
        contentType: 'post',
        likes, reactions: likes, comments, shares,
        engagement: engagementOf([likes, comments, shares]),
        views: null, reach: null, impressions: null, saves: null, clicks: null,
        raw: { likes, comments, shares },
      });
    } catch (error) {
      if (error.code === 'RATE_LIMITED' || error.code === 'RECONNECT_REQUIRED') throw error;
      // A single deleted post must not abort the whole sync.
      out.push({ platformPostId: id, availability: error.status === 404 ? 'NOT_FOUND' : 'ERROR', raw: { error: error.code } });
    }
  }
  return out;
}

export async function fetchInstagramAccountSnapshot(igUserId, token, fetchImpl = fetch) {
  const d = await graph(`/${encodeURIComponent(igUserId)}?fields=username,followers_count,media_count`, token, fetchImpl);
  return {
    accountId: String(igUserId),
    name: d.username ? `@${d.username}` : 'Instagram',
    followers: num(d.followers_count),
    raw: { followers_count: d.followers_count ?? null, media_count: d.media_count ?? null },
  };
}

export async function fetchInstagramMediaMetrics(mediaIds, token, fetchImpl = fetch) {
  const out = [];
  for (const id of [...new Set((mediaIds || []).filter(Boolean))]) {
    try {
      const d = await graph(`/${encodeURIComponent(id)}?fields=like_count,comments_count,media_type,media_product_type,timestamp,caption,permalink`, token, fetchImpl);
      const likes = num(d.like_count);
      const comments = num(d.comments_count);
      out.push({
        platformPostId: id, availability: 'AVAILABLE',
        title: (d.caption || '').slice(0, 300) || null,
        publishedAt: d.timestamp || null,
        permalink: d.permalink || null,
        // REELS/VIDEO/CAROUSEL_ALBUM/IMAGE, lowercased for content-type analysis.
        contentType: String(d.media_product_type || d.media_type || '').toLowerCase() || null,
        likes, reactions: likes, comments,
        engagement: engagementOf([likes, comments]),
        // Require instagram_manage_insights, which is not granted.
        shares: null, saves: null, reach: null, impressions: null, views: null, clicks: null,
        raw: { like_count: d.like_count ?? null, comments_count: d.comments_count ?? null, media_type: d.media_type || null },
      });
    } catch (error) {
      if (error.code === 'RATE_LIMITED' || error.code === 'RECONNECT_REQUIRED') throw error;
      out.push({ platformPostId: id, availability: error.status === 404 ? 'NOT_FOUND' : 'ERROR', raw: { error: error.code } });
    }
  }
  return out;
}
