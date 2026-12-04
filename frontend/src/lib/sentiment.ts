// Market sentiment from CoinMarketCap, through the same-site
// Vercel proxy /api/cmc on a real host, which adds the CMC key
// server side from the CMC_API_KEY env var, so the key never lands
// in the browser bundle and never sits in this repo. On localhost
// there is no Vercel function, so the browser falls back to the
// keyless public API there, which is rate limited but needs no key.
// It is NOT a static card. Sentiment here is a shift per timeframe:
// Fear and Greed now versus at the open of the selected market
// window, plus how the live SOL price moved in the same window.
// Honest limit, verified 4 Dec 2026: Fear and Greed is a daily
// index, one value per day, and the historical endpoint is daily
// points too. It cannot move inside a 30m or 1h window on its own.
// The keyless endpoints also rate limit anonymous access (error
// 1022, verified live), so the historical fetch is best effort, once
// a day, and the real per timeframe shift is tracked locally: this
// browser records a sample on every sentiment fetch, with the live
// SOL price at that moment, and the shift is computed from those
// samples. No past value is ever invented. If no sample exists at or
// before the market open, the row says so and tracks from now.
// The shift moves the frontend house odds preview, weight 0.10
// in houseOdds.ts. The on chain program does not take sentiment
// yet, so the program is still the authority on locked odds.
function isRealHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  return host !== 'localhost' && host !== '127.0.0.1' && host !== '';
}

const CMC_PROXY_URL =
  isRealHost() && typeof window !== 'undefined'
    ? `${window.location.origin}/api/cmc`
    : null;

const FEAR_GREED_PATH = '/v3/fear-and-greed/latest';
const FEAR_GREED_HIST_PATH = '/v3/fear-and-greed/historical';
const GLOBAL_METRICS_PATH = '/v1/global-metrics/quotes/latest';
// Keyless public API, localhost fallback only. No key is ever sent
// from the browser, keyed or keyless, the proxy adds the key.
const FEAR_GREED_URL =
  'https://pro-api.coinmarketcap.com/public-api/v3/fear-and-greed/latest';
const FEAR_GREED_HIST_URL =
  'https://pro-api.coinmarketcap.com/public-api/v3/fear-and-greed/historical';
const GLOBAL_METRICS_URL =
  'https://pro-api.coinmarketcap.com/public-api/v1/global-metrics/quotes/latest';
const CACHE_MS = 10 * 60 * 1000;
const SAMPLES_KEY = 'gerda.sentiment-samples.v1';
const MAX_SAMPLES = 288;

export type FearGreedClass =
  | 'Extreme fear'
  | 'Fear'
  | 'Neutral'
  | 'Greed'
  | 'Extreme greed';

export interface FearGreed {
  value: number;
  classification: FearGreedClass;
  updateTime: string;
}

export interface GlobalMetrics {
  btcDominance: number;
  totalMarketCapUsd: number;
}

export interface Sentiment {
  fearGreed: FearGreed | null;
  globalMetrics: GlobalMetrics | null;
}

// One locally tracked reading: Fear and Greed plus the live SOL
// price at the same moment, so both shifts share the same clock.
// priceUsd is null for a historical daily point, which has no
// intraday SOL price attached.
export interface SentimentSample {
  at: number;
  fearGreedValue: number;
  classification: FearGreedClass;
  priceUsd: number | null;
}

export interface SentimentShift {
  baseline: SentimentSample;
  baselineKind: 'open' | 'first-in-window';
  currentValue: number;
  currentClassification: FearGreedClass;
  delta: number;
  priceDeltaPct: number | null;
  currentPriceUsd: number | null;
}

export function loadSentimentSamples(): SentimentSample[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(SAMPLES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s): s is SentimentSample =>
        typeof s === 'object' &&
        s !== null &&
        typeof (s as SentimentSample).at === 'number' &&
        typeof (s as SentimentSample).fearGreedValue === 'number' &&
        isFearGreedClass((s as SentimentSample).classification),
    );
  } catch {
    return [];
  }
}

function saveSentimentSamples(samples: SentimentSample[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SAMPLES_KEY, JSON.stringify(samples.slice(-MAX_SAMPLES)));
  } catch {
    // Storage full or unavailable, tracking just stays in memory.
  }
}

// Record one sample and return the full list. Same value and price
// within 60 seconds is a duplicate fetch, not a new reading.
export function recordSentimentSample(
  fearGreed: FearGreed,
  priceUsd: number | null,
): SentimentSample[] {
  const samples = loadSentimentSamples();
  const now = Date.now();
  const last = samples[samples.length - 1];
  if (
    last &&
    now - last.at < 60_000 &&
    last.fearGreedValue === fearGreed.value &&
    last.priceUsd === priceUsd
  ) {
    return samples;
  }
  samples.push({
    at: now,
    fearGreedValue: fearGreed.value,
    classification: fearGreed.classification,
    priceUsd,
  });
  const kept = samples.slice(-MAX_SAMPLES);
  saveSentimentSamples(kept);
  return kept;
}

// Seed daily historical points, best effort, once a day. Each point
// is one day, so it can only anchor the 1d window, never a 30m, 1h
// or 4h window. Returns the samples after seeding, unchanged on
// any failure, including the anonymous rate limit (error 1022).
let histFetchedAt = 0;
export async function seedSentimentHistory(): Promise<SentimentSample[]> {
  const samples = loadSentimentSamples();
  if (Date.now() - histFetchedAt < 24 * 60 * 60 * 1000) return samples;
  histFetchedAt = Date.now();
  try {
    const body = await fetchJson(FEAR_GREED_HIST_PATH, FEAR_GREED_HIST_URL);
    if (body === null || typeof body !== 'object') return samples;
    const data = (body as { data?: unknown }).data;
    if (!Array.isArray(data)) return samples;
    const seeded = [...samples];
    for (const row of data) {
      if (typeof row !== 'object' || row === null) continue;
      const r = row as { timestamp?: unknown; value?: unknown; value_classification?: unknown };
      const at = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN;
      if (!Number.isFinite(at) || typeof r.value !== 'number') continue;
      if (!isFearGreedClass(r.value_classification)) continue;
      if (seeded.some((s) => Math.abs(s.at - at) < 12 * 60 * 60 * 1000)) continue;
      seeded.push({
        at,
        fearGreedValue: r.value,
        classification: r.value_classification,
        priceUsd: null,
      });
    }
    seeded.sort((a, b) => a.at - b.at);
    const kept = seeded.slice(-MAX_SAMPLES);
    saveSentimentSamples(kept);
    return kept;
  } catch {
    return samples;
  }
}

// Shift for one market window. Baseline is the last sample at or
// before the window open; if none exists, the earliest sample inside
// the window, labelled first-in-window, never presented as the open.
// Returns null when there is no sample at all, or no current value.
export function shiftForWindow(
  samples: SentimentSample[],
  windowStartMs: number,
  current: FearGreed | null,
  currentPriceUsd: number | null,
): SentimentShift | null {
  if (current === null) return null;
  const sorted = [...samples].sort((a, b) => a.at - b.at);
  let baseline: SentimentSample | null = null;
  let baselineKind: 'open' | 'first-in-window' = 'open';
  for (const s of sorted) {
    if (s.at <= windowStartMs) baseline = s;
    else break;
  }
  if (baseline === null) {
    baseline = sorted.find((s) => s.at >= windowStartMs) ?? null;
    baselineKind = 'first-in-window';
  }
  if (baseline === null) return null;
  const priceDeltaPct =
    baseline.priceUsd !== null &&
    currentPriceUsd !== null &&
    baseline.priceUsd > 0
      ? ((currentPriceUsd - baseline.priceUsd) / baseline.priceUsd) * 100
      : null;
  return {
    baseline,
    baselineKind,
    currentValue: current.value,
    currentClassification: current.classification,
    delta: current.value - baseline.fearGreedValue,
    priceDeltaPct,
    currentPriceUsd,
  };
}

let cached: { at: number; value: Sentiment } | null = null;
let inFlight: Promise<Sentiment> | null = null;

function isFearGreedClass(v: unknown): v is FearGreedClass {
  return (
    v === 'Extreme fear' ||
    v === 'Fear' ||
    v === 'Neutral' ||
    v === 'Greed' ||
    v === 'Extreme greed'
  );
}

async function fetchJson(path: string, keylessUrl: string): Promise<unknown> {
  if (CMC_PROXY_URL !== null) {
    try {
      const res = await fetch(CMC_PROXY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) return null;
      return (await res.json()) as unknown;
    } catch {
      return null;
    }
  }
  const res = await fetch(keylessUrl, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) return null;
  try {
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

async function fetchFearGreed(): Promise<FearGreed | null> {
  const body = await fetchJson(FEAR_GREED_PATH, FEAR_GREED_URL);
  if (body === null || typeof body !== 'object') return null;
  // Rate limited anonymous access comes back as a status object with
  // error_code 1022 and no data, not as a thrown error.
  const data = (body as { data?: unknown }).data;
  if (data === null || data === undefined || typeof data !== 'object') return null;
  const d = data as { value?: unknown; value_classification?: unknown; update_time?: unknown };
  if (typeof d.value !== 'number' || !isFearGreedClass(d.value_classification)) return null;
  return {
    value: d.value,
    classification: d.value_classification,
    updateTime: typeof d.update_time === 'string' ? d.update_time : '',
  };
}

async function fetchGlobalMetrics(): Promise<GlobalMetrics | null> {
  const body = await fetchJson(GLOBAL_METRICS_PATH, GLOBAL_METRICS_URL);
  if (body === null || typeof body !== 'object') return null;
  const data = (body as { data?: unknown }).data;
  if (data === null || data === undefined || typeof data !== 'object') return null;
  const d = data as { btc_dominance?: unknown; quote?: unknown };
  const quote = (d.quote as { USD?: unknown } | undefined)?.USD as
    | { total_market_cap?: unknown }
    | undefined;
  if (typeof d.btc_dominance !== 'number' || typeof quote?.total_market_cap !== 'number') return null;
  return {
    btcDominance: d.btc_dominance,
    totalMarketCapUsd: quote.total_market_cap,
  };
}

export function fearGreedClassName(classification: FearGreedClass): string {
  switch (classification) {
    case 'Extreme fear':
      return 'sent-extreme-fear';
    case 'Fear':
      return 'sent-fear';
    case 'Neutral':
      return 'sent-neutral';
    case 'Greed':
      return 'sent-greed';
    case 'Extreme greed':
      return 'sent-extreme-greed';
  }
}

export async function fetchSentiment(): Promise<Sentiment> {
  if (cached !== null && Date.now() - cached.at < CACHE_MS) return cached.value;
  if (inFlight !== null) return inFlight;
  inFlight = (async () => {
    const [fearGreed, globalMetrics] = await Promise.all([
      fetchFearGreed().catch(() => null),
      fetchGlobalMetrics().catch(() => null),
    ]);
    const value: Sentiment = { fearGreed, globalMetrics };
    cached = { at: Date.now(), value };
    return value;
  })();
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}
