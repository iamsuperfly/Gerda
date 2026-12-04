// Live SOL/USD price, Pyth on chain first, public APIs as fallback.
// Why a fallback exists: the Pyth push feed account reads fine from a
// server, but in a browser the devnet RPC call can fail or rate limit,
// and the old code then showed Loading forever with no error and no
// retry path. That missing price also made the frontend fall back to
// a hardcoded $70 preview threshold, which is what the live site showed.
import { Connection, PublicKey } from '@solana/web3.js';
import {
  SOL_USD_FEED_ID_HEX,
  SOL_USD_PUSH_FEED_ACCOUNT,
} from './solana';

export interface LivePrice {
  priceUsd: number;
  confUsd: number;
  publishTime: Date;
  ageSeconds: number;
  source: 'Pyth' | 'CoinGecko' | 'Binance';
}

const DISCRIMINATOR_HEX = '22f123639d7ef4cd';

export function parsePriceUpdateV2(data: Buffer): LivePrice | null {
  if (data.length < 134) return null;
  if (data.subarray(0, 8).toString('hex') !== DISCRIMINATOR_HEX) return null;
  if (data[40] !== 1) return null; // not Fully verified
  const off = 41;
  const feedId = data.subarray(off, off + 32).toString('hex');
  if (feedId !== SOL_USD_FEED_ID_HEX) return null;
  const price = data.readBigInt64LE(off + 32);
  const conf = data.readBigUInt64LE(off + 40);
  const exponent = data.readInt32LE(off + 48);
  const publishTime = Number(data.readBigInt64LE(off + 52));
  const scale = 10 ** exponent;
  return {
    priceUsd: Number(price) * scale,
    confUsd: Number(conf) * scale,
    publishTime: new Date(publishTime * 1000),
    ageSeconds: Math.max(0, Math.floor(Date.now() / 1000) - publishTime),
    source: 'Pyth',
  };
}

async function fetchJson(url: string, timeoutMs = 8000): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function fetchCoinGecko(): Promise<LivePrice | null> {
  const data = await fetchJson(
    'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd',
  ) as { solana?: { usd?: number } } | null;
  const price = data?.solana?.usd;
  if (typeof price !== 'number' || price <= 0) return null;
  return {
    priceUsd: price,
    confUsd: 0,
    publishTime: new Date(),
    ageSeconds: 0,
    source: 'CoinGecko',
  };
}

async function fetchBinance(): Promise<LivePrice | null> {
  const data = await fetchJson(
    'https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT',
  ) as { price?: string } | null;
  const price = data?.price ? Number(data.price) : NaN;
  if (!Number.isFinite(price) || price <= 0) return null;
  return {
    priceUsd: price,
    confUsd: 0,
    publishTime: new Date(),
    ageSeconds: 0,
    source: 'Binance',
  };
}

export async function fetchLiveSolPrice(
  connection: Connection,
  account: PublicKey = SOL_USD_PUSH_FEED_ACCOUNT,
): Promise<LivePrice | null> {
  try {
    const info = await connection.getAccountInfo(account);
    if (info?.data) {
      const parsed = parsePriceUpdateV2(Buffer.from(info.data));
      if (parsed && parsed.ageSeconds < 120) return parsed;
    }
  } catch {
    // Fall through to the public APIs below.
  }
  return (await fetchCoinGecko()) ?? (await fetchBinance());
}
