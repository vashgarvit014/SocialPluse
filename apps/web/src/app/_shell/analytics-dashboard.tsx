'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

type Readiness = { platform: string; state: string; label: string; detail: string; unavailable?: string[] };
type PostRow = {
  platform: string; id: string; title: string | null; publishedAt: string | null;
  contentType: string; permalink: string | null; availability: string;
  views: number | null; likes: number | null; comments: number | null; shares: number | null;
  saves: number | null; reach: number | null; impressions: number | null; engagement: number | null;
};
type PlatformTotal = {
  platform: string; posts: number; measuredPosts: number; engagement: number | null;
  avgEngagement: number | null; followers: number | null; reach: number | null;
  impressions: number | null; publishedAttempts: number; successRate: number | null;
};
type Overview = {
  enabled: boolean; days?: number; platforms?: string[];
  syncState?: Array<{ platform: string; last_sync_at: string | null; status: string; last_error: string | null }>;
  kpis?: Record<string, number | null>;
  publishing?: Array<{ platform: string; attempts: number; succeeded: number; failed: number; successRate: number | null }>;
  platformTotals?: PlatformTotal[];
  posts?: PostRow[];
  audience?: Array<{ platform: string; date: string; followers: number | null }>;
  contentTypes?: Array<{ type: string; posts: number; avgEngagement: number | null; sufficient: boolean }>;
  hashtags?: { sufficient: boolean; mostUsed: Array<{ tag: string; uses: number; platforms: string[]; avgEngagement: number | null }>; ranked: Array<{ tag: string; uses: number; avgEngagement: number | null }> };
  bestTime?: { sufficient: boolean; total: number; required: number; slots: Array<{ platform: string; dow: number; hour: number; posts: number }> };
  insights?: { sufficient: boolean; reason?: string; insights: Array<{ kind: string; text: string }> };
  readiness?: Readiness[];
};

const C = { ink: '#0F172A', sub: '#64748B', line: '#E2E8F0', card: '#FFF', bg: '#F8FAFC', good: '#047857', warn: '#B45309', accent: '#6D28D9' };
const RANGES = [7, 30, 90] as const;
const PLATFORMS = [
  { id: 'all', label: 'All Platforms' },
  { id: 'facebook', label: 'Facebook' },
  { id: 'instagram', label: 'Instagram' },
  { id: 'linkedin', label: 'LinkedIn' },
];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SORTS = [
  { id: 'engagement', label: 'Highest engagement' },
  { id: 'likes', label: 'Most reactions' },
  { id: 'comments', label: 'Most comments' },
  { id: 'latest', label: 'Latest' },
];

const fmt = (v: number | null | undefined) => (v === null || v === undefined ? null : v.toLocaleString());

/** A provider that does not expose a metric yields null; rendering 0 would assert a measurement never taken. */
function Metric({ label, value, change, note }: { label: string; value: number | null | undefined; change?: number | null; note?: string }) {
  const none = value === null || value === undefined;
  return (
    <div style={{ background: C.card, border: `1px solid ${C.line}`, borderRadius: 12, padding: '14px 16px', minWidth: 0 }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: C.sub, letterSpacing: '.04em', textTransform: 'uppercase' }}>{label}</div>
      <div style={{ fontSize: none ? 13.5 : 24, fontWeight: 800, color: none ? C.sub : C.ink, marginTop: 6 }}>
        {none ? 'Not available' : fmt(value)}
      </div>
      {!none && change !== null && change !== undefined && (
        <div style={{ fontSize: 11.5, fontWeight: 700, marginTop: 3, color: change >= 0 ? C.good : '#DC2626' }}>
          {change >= 0 ? '+' : ''}{change}% vs previous period
        </div>
      )}
      {note && <div style={{ fontSize: 10.5, color: C.sub, marginTop: 4, lineHeight: 1.5 }}>{note}</div>}
    </div>
  );
}

/** Inline SVG rather than a charting dependency — the project has none installed. */
function Bars({ rows }: { rows: Array<{ label: string; value: number | null }> }) {
  const measured = rows.filter((r) => r.value !== null) as Array<{ label: string; value: number }>;
  if (!measured.length) return <Note>No measured values in this period.</Note>;
  const max = Math.max(...measured.map((r) => r.value), 1);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {rows.map((r) => (
        <div key={r.label} style={{ display: 'grid', gridTemplateColumns: '96px 1fr 68px', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 12, color: C.ink, textTransform: 'capitalize' }}>{r.label}</span>
          <span style={{ background: '#F1F5F9', borderRadius: 999, height: 8, overflow: 'hidden' }}>
            <span style={{ display: 'block', height: '100%', width: `${r.value === null ? 0 : (r.value / max) * 100}%`, background: C.accent }} />
          </span>
          <span style={{ fontSize: 11.5, color: r.value === null ? C.sub : C.ink, textAlign: 'right' }}>
            {r.value === null ? 'n/a' : fmt(r.value)}
          </span>
        </div>
      ))}
    </div>
  );
}

function Line({ points, label }: { points: number[]; label: string }) {
  if (points.length < 2) return <Note>Not enough history yet to chart {label}.</Note>;
  const w = 560, h = 110, pad = 6;
  const max = Math.max(...points), min = Math.min(...points), span = max - min || 1;
  const d = points.map((p, i) => {
    const x = pad + (i * (w - pad * 2)) / (points.length - 1);
    const y = h - pad - ((p - min) / span) * (h - pad * 2);
    return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return (
    <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${label} over time`} style={{ width: '100%', height: 110 }}>
      <path d={d} fill="none" stroke={C.accent} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

const Note = ({ children }: { children: React.ReactNode }) => (
  <div style={{ fontSize: 12.5, color: C.sub, lineHeight: 1.6 }}>{children}</div>
);

function Panel({ title, children, aside }: { title: string; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <section style={{ background: C.card, border: `1px solid ${C.line}`, borderRadius: 12, padding: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0, fontSize: 14, fontWeight: 800, color: C.ink }}>{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

export default function AnalyticsDashboard() {
  const [days, setDays] = useState<number>(30);
  const [platform, setPlatform] = useState<string>('all');
  const [sort, setSort] = useState<string>('engagement');
  const [data, setData] = useState<Overview | null>(null);
  const [state, setState] = useState<'loading' | 'syncing' | 'ready' | 'error'>('loading');
  const [message, setMessage] = useState('');

  const load = useCallback(async (range: number, plat: string) => {
    try {
      const q = new URLSearchParams({ days: String(range) });
      if (plat !== 'all') q.set('platforms', plat);
      const res = await fetch(`/api/analytics/social/overview?${q}`);
      if (!res.ok) {
        setState('error');
        setMessage(res.status === 401 ? 'Sign in to see your analytics.' : 'Analytics are temporarily unavailable.');
        return;
      }
      setData(await res.json());
      setState('ready');
    } catch {
      setState('error');
      setMessage('Analytics are temporarily unavailable.');
    }
  }, []);

  useEffect(() => { void load(days, platform); }, [days, platform, load]);

  async function refresh() {
    setState('syncing'); setMessage('');
    try {
      const res = await fetch('/api/analytics/social/sync', { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (res.status === 429) setMessage(body.message || 'Analytics were refreshed moments ago.');
      else {
        const codes = Object.values(body.results || {}).map((r) => (r as { code?: string }).code).filter(Boolean);
        if (codes.includes('RECONNECT_REQUIRED')) setMessage('Reconnect your account to enable analytics.');
        else if (codes.includes('RATE_LIMITED')) setMessage('Provider rate limit reached. Data will refresh later.');
        else if (codes.includes('PERMISSION_REQUIRED')) setMessage('Additional analytics permission is required.');
      }
    } catch {
      setMessage('Analytics provider is temporarily unavailable.');
    }
    await load(days, platform);
  }

  const posts = useMemo(() => {
    const list = [...(data?.posts || [])];
    const by = (k: keyof PostRow) => (a: PostRow, b: PostRow) => (Number(b[k] ?? -1) - Number(a[k] ?? -1));
    if (sort === 'latest') return list.sort((a, b) => new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime());
    return list.sort(by(sort as keyof PostRow));
  }, [data, sort]);

  if (state === 'loading') return <div style={{ padding: 32, color: C.sub, fontSize: 13 }}>Loading analytics…</div>;
  if (state === 'error') return <div style={{ padding: 32, color: C.sub, fontSize: 13 }}>{message}</div>;
  if (data && data.enabled === false) return <div style={{ padding: 32, color: C.sub, fontSize: 13 }}>Analytics are turned off for this workspace.</div>;

  const k = data?.kpis || {};
  const totals = data?.platformTotals || [];
  const lastSync = (data?.syncState || []).map((s) => s.last_sync_at).filter(Boolean).sort().pop();
  const followerSeries = (data?.audience || []).filter((a) => a.followers !== null).map((a) => a.followers as number);

  return (
    <div style={{ padding: '24px 32px', display: 'flex', flexDirection: 'column', gap: 18, background: C.bg, flex: 1 }}>
      {/* Filters */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
        <div style={{ display: 'flex', gap: 6 }}>
          {RANGES.map((r) => (
            <button key={r} type="button" onClick={() => setDays(r)}
              style={{ border: `1px solid ${days === r ? C.ink : C.line}`, background: days === r ? C.ink : C.card, color: days === r ? '#fff' : C.ink, borderRadius: 8, padding: '7px 12px', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>
              Last {r} days
            </button>
          ))}
        </div>
        <select value={platform} onChange={(e) => setPlatform(e.target.value)}
          style={{ border: `1px solid ${C.line}`, borderRadius: 8, padding: '8px 10px', fontSize: 12, fontWeight: 700, color: C.ink, background: C.card }}>
          {PLATFORMS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
        <div style={{ flex: 1 }} />
        <span style={{ fontSize: 11.5, color: C.sub }}>
          {lastSync ? `Last synced: ${new Date(lastSync).toLocaleString()}` : 'Not synced yet'}
        </span>
        <a href={`/api/analytics/social/report?period=monthly&days=${days}&format=csv`}
          style={{ border: `1px solid ${C.line}`, borderRadius: 8, padding: '8px 12px', fontSize: 12, fontWeight: 700, color: C.ink, textDecoration: 'none', background: C.card }}>
          Export CSV
        </a>
        <button type="button" onClick={() => void refresh()} disabled={state === 'syncing'}
          style={{ border: 0, borderRadius: 8, padding: '8px 14px', background: C.ink, color: '#fff', fontSize: 12, fontWeight: 800, cursor: state === 'syncing' ? 'wait' : 'pointer' }}>
          {state === 'syncing' ? 'Refreshing analytics…' : 'Refresh Analytics'}
        </button>
      </div>

      {message && <div role="status" style={{ fontSize: 12.5, color: C.warn, background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 10, padding: '10px 12px' }}>{message}</div>}

      {/* KPIs */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(168px, 1fr))', gap: 12 }}>
        <Metric label="Engagement" value={k.engagement} change={k.engagementChange} />
        <Metric label="Followers" value={k.followers} />
        <Metric label="Published posts" value={k.publishedPosts} note={`${k.publishAttempts ?? 0} attempts`} />
        <Metric label="Reach" value={k.reach} note="Needs read_insights (Meta App Review)." />
        <Metric label="Impressions" value={k.impressions} note="Needs read_insights (Meta App Review)." />
        <Metric label="Engagement rate" value={k.engagementRate} note="Requires reach or impressions as a denominator." />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 14 }}>
        <Panel title="Platform comparison">
          {totals.length === 0 ? <Note>No analytics data available yet.</Note> : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, minWidth: 420 }}>
                <thead><tr style={{ textAlign: 'left', color: C.sub }}>
                  {['Platform', 'Posts', 'Engagement', 'Followers', 'Success'].map((h) => (
                    <th key={h} style={{ padding: '7px 8px', borderBottom: `1px solid ${C.line}`, fontWeight: 700 }}>{h}</th>
                  ))}
                </tr></thead>
                <tbody>
                  {totals.map((t) => (
                    <tr key={t.platform}>
                      <td style={{ padding: '8px', borderBottom: `1px solid ${C.line}`, textTransform: 'capitalize', fontWeight: 700 }}>{t.platform}</td>
                      <td style={{ padding: '8px', borderBottom: `1px solid ${C.line}` }}>{t.posts}</td>
                      <td style={{ padding: '8px', borderBottom: `1px solid ${C.line}`, color: t.engagement === null ? C.sub : C.ink }}>{t.engagement === null ? 'Not available' : fmt(t.engagement)}</td>
                      <td style={{ padding: '8px', borderBottom: `1px solid ${C.line}`, color: t.followers === null ? C.sub : C.ink }}>{t.followers === null ? 'Not available' : fmt(t.followers)}</td>
                      <td style={{ padding: '8px', borderBottom: `1px solid ${C.line}` }}>{t.successRate === null ? '—' : `${t.successRate}%`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Note>Reach is not normalised across platforms — no connected provider currently returns it.</Note>
            </div>
          )}
        </Panel>

        <Panel title="Audience growth">
          <Line points={followerSeries} label="followers" />
        </Panel>
      </div>

      <Panel title="Top performing posts" aside={
        <select value={sort} onChange={(e) => setSort(e.target.value)} style={{ border: `1px solid ${C.line}`, borderRadius: 8, padding: '6px 9px', fontSize: 11.5, fontWeight: 700, color: C.ink }}>
          {SORTS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
      }>
        {posts.length === 0 ? <Note>No analytics data available yet. Publish a post, then choose Refresh Analytics.</Note> : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, minWidth: 720 }}>
              <thead><tr style={{ textAlign: 'left', color: C.sub }}>
                {['Post', 'Platform', 'Type', 'Published', 'Reactions', 'Comments', 'Shares', 'Engagement', 'Status'].map((h) => (
                  <th key={h} style={{ padding: '7px 8px', borderBottom: `1px solid ${C.line}`, fontWeight: 700 }}>{h}</th>
                ))}
              </tr></thead>
              <tbody>
                {posts.map((p) => (
                  <tr key={`${p.platform}-${p.id}`}>
                    <td style={{ padding: '8px', borderBottom: `1px solid ${C.line}`, maxWidth: 240 }}>
                      {p.permalink
                        ? <a href={p.permalink} target="_blank" rel="noreferrer" style={{ color: C.ink, fontWeight: 700, textDecoration: 'none' }}>{p.title || p.id}</a>
                        : <span style={{ fontWeight: 700 }}>{p.title || p.id}</span>}
                    </td>
                    <td style={{ padding: '8px', borderBottom: `1px solid ${C.line}`, textTransform: 'capitalize' }}>{p.platform}</td>
                    <td style={{ padding: '8px', borderBottom: `1px solid ${C.line}` }}>{p.contentType}</td>
                    <td style={{ padding: '8px', borderBottom: `1px solid ${C.line}`, color: C.sub }}>{p.publishedAt ? new Date(p.publishedAt).toLocaleDateString() : '—'}</td>
                    {([p.likes, p.comments, p.shares, p.engagement] as Array<number | null>).map((v, i) => (
                      <td key={i} style={{ padding: '8px', borderBottom: `1px solid ${C.line}`, color: v === null ? C.sub : C.ink }}>
                        {v === null ? 'Not available' : fmt(v)}
                      </td>
                    ))}
                    <td style={{ padding: '8px', borderBottom: `1px solid ${C.line}`, color: p.availability === 'AVAILABLE' ? C.good : C.warn }}>
                      {p.availability === 'AVAILABLE' ? 'Available' : p.availability === 'NOT_FOUND' ? 'Not found' : p.availability === 'PRIVATE' ? 'Private' : 'Restricted'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 14 }}>
        <Panel title="Content type performance">
          {(data?.contentTypes || []).length === 0 ? <Note>No measured posts in this period.</Note> : (
            <>
              <Bars rows={(data?.contentTypes || []).map((c) => ({ label: `${c.type} (${c.posts})`, value: c.avgEngagement }))} />
              <div style={{ marginTop: 8 }}><Note>Averages appear once a content type has at least 3 measured posts.</Note></div>
            </>
          )}
        </Panel>

        <Panel title="Publishing volume">
          <Bars rows={(data?.publishing || []).map((p) => ({ label: p.platform, value: p.succeeded }))} />
          <div style={{ marginTop: 8 }}><Note>SocialPulse publishing records — not provider engagement.</Note></div>
        </Panel>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 14 }}>
        <Panel title="Best time to post">
          {data?.bestTime?.sufficient
            ? <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {data.bestTime.slots.map((s) => (
                  <div key={s.platform} style={{ fontSize: 12.5, color: C.ink }}>
                    <strong style={{ textTransform: 'capitalize' }}>{s.platform}</strong> — {DAYS[s.dow]} around {String(s.hour).padStart(2, '0')}:00 ({s.posts} posts)
                  </div>
                ))}
              </div>
            : <Note>More publishing data is needed before SocialPulse can recommend a reliable best time. {data?.bestTime ? `${data.bestTime.total} of ${data.bestTime.required} posts so far.` : ''}</Note>}
        </Panel>

        <Panel title="Hashtag analytics">
          {data?.hashtags?.sufficient
            ? <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {data.hashtags.ranked.slice(0, 6).map((t) => (
                  <div key={t.tag} style={{ fontSize: 12.5 }}>
                    <strong>{t.tag}</strong> — {t.uses} uses, avg engagement {t.avgEngagement}
                  </div>
                ))}
                <Note>Historical association within this dataset, not a causal effect.</Note>
              </div>
            : <Note>More data is needed to evaluate hashtag performance.</Note>}
        </Panel>

        <Panel title="SocialPulse AI insights">
          {data?.insights?.sufficient
            ? <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {data.insights.insights.map((i, n) => (
                  <div key={n} style={{ fontSize: 12.5, color: C.ink, lineHeight: 1.6 }}>• {i.text}</div>
                ))}
              </div>
            : <Note>Not enough historical data to generate reliable AI insights. {data?.insights?.reason || ''}</Note>}
        </Panel>
      </div>

      <Panel title="Platform status">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 10 }}>
          {(data?.readiness || []).map((p) => (
            <div key={p.platform} style={{ border: `1px solid ${C.line}`, borderRadius: 10, padding: '10px 12px' }}>
              <div style={{ fontSize: 12.5, fontWeight: 800, color: C.ink, textTransform: 'capitalize' }}>{p.platform}</div>
              <div style={{ fontSize: 11.5, marginTop: 3, fontWeight: 600, color: p.state === 'AVAILABLE' ? C.good : C.warn }}>{p.label}</div>
              <div style={{ fontSize: 10.5, color: C.sub, marginTop: 4, lineHeight: 1.5 }}>{p.detail}</div>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}
