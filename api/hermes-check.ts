// Temporary key check, delete after use. Reads PYTH_API_KEY
// from the Vercel env vars (server side only, never returned)
// and asks Hermes for the first SOL update at or after a recent
// timestamp, on both hosts. Reports only the status and the
// publish times, never the key.
const SOL_FEED =
  'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';

async function checkHost(host: string, ts: number, key: string) {
  const url =
    `${host}/v2/updates/price/${ts}?ids[]=${SOL_FEED}&encoding=base64&parsed=true`;
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    let publishTime: number | null = null;
    let prevPublishTime: number | null = null;
    try {
      const body = JSON.parse(text);
      const p = Array.isArray(body.parsed) ? body.parsed[0] : null;
      if (p && p.price) {
        publishTime = p.price.publish_time ?? null;
        prevPublishTime =
          p.price.prev_publish_time ??
          (p.metadata ? p.metadata.prev_publish_time ?? null : null);
      }
    } catch {
      // Not JSON, report the raw start instead.
    }
    return {
      status: res.status,
      publishTime,
      prevPublishTime,
      bodyStart: text.slice(0, 120),
    };
  } catch (e) {
    return {
      status: 0,
      publishTime: null,
      prevPublishTime: null,
      bodyStart: e instanceof Error ? e.message : 'fetch failed',
    };
  }
}

export default async function handler(req: any, res: any): Promise<void> {
  const key = process.env.PYTH_API_KEY;
  if (!key) {
    res.status(503).json({ ok: false, error: 'PYTH_API_KEY not set' });
    return;
  }
  const ts = Math.floor(Date.now() / 1000) - 120;
  const [main, douro] = await Promise.all([
    checkHost('https://hermes.pyth.network', ts, key),
    checkHost('https://pyth.dourolabs.app/hermes', ts, key),
  ]);
  res.status(200).json({ ok: true, requestedTs: ts, main, douro });
}
