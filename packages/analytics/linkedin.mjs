// LinkedIn analytics adapter.
//
// Verified against the live API: GET /v2/socialActions/{urn} with the stored
// member token returns 403 ACCESS_DENIED ("Not enough permissions"). Member
// post analytics are not available on this connection, and no scope the app
// can request unilaterally changes that — organisation analytics require the
// Community Management API and LinkedIn partner approval.
//
// The adapter therefore reports its own unavailability honestly instead of
// pretending to fetch. Local publishing data (Layer 1) still works and is
// what the dashboard shows for LinkedIn.

export const LINKEDIN_UNAVAILABLE = ['reach', 'impressions', 'likes', 'reactions', 'comments', 'shares', 'engagement'];

export const LINKEDIN_READINESS = {
  platform: 'linkedin',
  state: 'PROVIDER_APPROVAL_REQUIRED',
  label: 'Additional LinkedIn API approval required',
  detail: 'Member post analytics return 403 for this connection. Organisation analytics need the Community Management API and LinkedIn partner approval. Publishing is unaffected.',
};

// Kept as a real adapter so the sync orchestrator treats every provider the
// same way; it simply never contacts LinkedIn.
export async function fetchLinkedInPostMetrics(postIds) {
  return (postIds || []).filter(Boolean).map((id) => ({
    platformPostId: id,
    availability: 'ERROR',
    // Nulls, not zeros: nothing was measured.
    likes: null, reactions: null, comments: null, shares: null,
    engagement: null, reach: null, impressions: null, views: null, saves: null, clicks: null,
    raw: { unavailable: 'PROVIDER_APPROVAL_REQUIRED' },
  }));
}

export async function fetchLinkedInAccountSnapshot() {
  return null;
}
