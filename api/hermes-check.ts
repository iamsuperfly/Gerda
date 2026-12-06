// TEMPORARY diagnostic route, added 6 Dec 2026 for the Hermes
// investigation. It asks both Hermes hosts for the latest SOL/USD
// price update, each with a 10 second timeout, and reports the HTTP
// status and the first 200 characters of the body for each. No
// secrets, no keys, no other logic. REMOVE after the check, do not
// leave diagnostic code in the repo.
const SOL_FEED_ID =
  'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';

const HOSTS: Record<string, string> = {
  main: 'https://hermes.pyth.network',
  beta: 'https://hermes-beta.pyth.network',
};

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

async function probe(base: string): Promise<{ status: number | null; body: string }> {
  const url = `${base}/v2/updates/price/latest?ids[]=${SOL_FEED_ID}&encoding=base64`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const upstream = await fetch(url, { signal: controller.signal });
    const text = await upstream.text();
    return { status: upstream.status, body: text.slice(0, 200) };
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      return { status: null, body: 'timed out after 10 seconds' };
    }
    return { status: null, body: `unreachable: ${(e as Error).message}` };
  } finally {
    clearTimeout(timeout);
  }
}

export default async function handler(req: any, res: any): Promise<void> {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    json(res, 405, { error: 'GET only' });
    return;
  }
  const [main, beta] = await Promise.all([probe(HOSTS.main), probe(HOSTS.beta)]);
  json(res, 200, { main, beta });
}
