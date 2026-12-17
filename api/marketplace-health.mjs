// Preview-only, read-only diagnostics. Never returns credentials, rows, or personal data.
// Its purpose is to distinguish a paused Supabase HTTP API from missing marketplace tables
// when database management tools are unable to authenticate.
const tables = ['profiles', 'work_posts', 'work_applications'];

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  if (process.env.VERCEL_ENV !== 'preview') {
    return res.status(404).json({ error: 'Not found' });
  }

  const url = String(process.env.SHIFTSTACK_SUPABASE_URL || '').replace(/\/+$/, '');
  const key = String(process.env.SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY || '');
  if (!/^https:\/\/[-a-z0-9.]+\.supabase\.co$/i.test(url) || !key) {
    return res.status(503).json({ ready: false, reason: 'missing_config' });
  }

  async function probe(path) {
    try {
      const response = await fetch(url + path, {
        method: 'GET',
        headers: { apikey: key, accept: 'application/json' },
        signal: AbortSignal.timeout(7000)
      });
      const state = response.ok ? 'reachable' :
        response.status === 404 ? 'missing' :
        [401, 403].includes(response.status) ? 'access_denied' : 'unavailable';
      return state + '_' + response.status;
    } catch {
      return 'unreachable';
    }
  }

  const results = await Promise.all([
    probe('/auth/v1/health'),
    ...tables.map(t => probe('/rest/v1/' + t + '?select=id&limit=0'))
  ]);
  // This is diagnostic health, NOT authorization or RLS test evidence.
  return res.status(200).json({
    mode: 'preview_read_only',
    auth: results[0],
    tables: Object.fromEntries(tables.map((table, i) => [table, results[i + 1]])),
    sharedPrivateBetaEnabled: process.env.SHIFTSTACK_MARKETPLACE_LIVE_ENABLED === 'true',
    publicMarketEnabled: false,
    note: 'A 401 anonymous table probe is expected after hardening. Authentication, RLS and payments require separate tests.'
  });
}
