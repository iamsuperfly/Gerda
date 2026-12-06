// Vercel serverless function for the public settled results list.
// The browser never talks to Supabase directly. It calls /api/settled
// on the same site, and this function talks to Supabase with the
// service role key, server side only, using the Vercel env vars
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (no VITE_ prefix, so
// they never land in the browser bundle). The keys are never
// returned, never logged, and never appear in any response.
//
// Public, no auth: it returns only the earliest recorded locked odds
// per side for each market id asked about, an aggregate, never a
// wallet, a stake, or any personal bet history. The odds come from
// two tables: single bets in bets, and multi slip legs in
// multi_legs. A leg in a slip is a real bet on its market, so a
// market bet on only through a slip still shows the odds it was
// offered. The settlement truth itself, winner, close price,
// threshold, comes from the chain, read by the browser straight
// from the market accounts, so this endpoint only adds the odds
// that were offered, which the chain does not store. The earliest
// bet on each side is the closest record to the odds at open.
// A market nobody bet on has no odds recorded.
//
// POST with a JSON body { marketIds: number[] }, at most 50 ids.
// Returns { odds: { [marketId]: { yesOddsMilli: number | null,
// noOddsMilli: number | null } } }. If Supabase is down or not
// configured, it answers 503 with { ok: false }, and the page still
// shows the settled list from the chain, with the odds shown as
// not recorded, instead of hiding the results.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

async function sb(path: string): Promise<any> {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error('Supabase not configured');
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'content-type': 'application/json',
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Supabase request failed (${res.status})`);
  }
  if (!text) return null;
  return JSON.parse(text);
}

export default async function handler(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    json(res, 405, { error: 'POST only' });
    return;
  }
  let body: unknown = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      json(res, 400, { error: 'Invalid JSON body' });
      return;
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    json(res, 400, { error: 'Expected a single JSON object' });
    return;
  }
  const ids = (body as Record<string, unknown>).marketIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50) {
    json(res, 400, { error: 'marketIds must be a non-empty list of at most 50 market ids' });
    return;
  }
  const clean: number[] = [];
  for (const v of ids) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
      json(res, 400, { error: 'marketIds must be positive integers' });
      return;
    }
    if (!clean.includes(v)) clean.push(v);
  }
  try {
    const [singleRows, multiRows] = await Promise.all([
      sb(
        `bets?market_id=in.(${clean.join(',')})&select=market_id,side,locked_odds_milli,created_at&order=created_at.asc&limit=1000`,
      ).catch(() => []),
      sb(
        `multi_legs?market_id=in.(${clean.join(',')})&select=market_id,side,locked_odds_milli,created_at&order=created_at.asc&limit=1000`,
      ).catch(() => []),
    ]);
    const odds: Record<string, { yesOddsMilli: number | null; noOddsMilli: number | null }> = {};
    for (const id of clean) odds[String(id)] = { yesOddsMilli: null, noOddsMilli: null };
    const rows = [
      ...(Array.isArray(singleRows) ? singleRows : []),
      ...(Array.isArray(multiRows) ? multiRows : []),
    ].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    for (const row of rows) {
      const entry = odds[String(row.market_id)];
      if (!entry) continue;
      if (typeof row.locked_odds_milli !== 'number' || row.locked_odds_milli <= 0) continue;
      if (row.side === 1 && entry.yesOddsMilli === null) entry.yesOddsMilli = row.locked_odds_milli;
      if (row.side === 2 && entry.noOddsMilli === null) entry.noOddsMilli = row.locked_odds_milli;
    }
    json(res, 200, { odds });
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'unknown error';
    console.error('[Gerda] settled odds failed', reason);
    json(res, 503, { ok: false, error: 'Settled odds are unavailable right now' });
  }
}
