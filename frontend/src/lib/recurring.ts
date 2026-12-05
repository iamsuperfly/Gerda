import { PublicKey } from '@solana/web3.js';

export const KEEPER_CREATOR = new PublicKey(
  '92cd93P9rMioGAr9ztxq2NUxai1pD1VdyHfrwXrewBNP',
);

// The deploy wallet before the key rotation on 5 Dec 2026, about
// 00:20 WAT. Its private key was public on GitHub, so the upgrade
// authority moved to KEEPER_CREATOR above and the old wallet was
// revoked. Markets created before the rotation live under this old
// creator PDA, market seeds are [market, creator, id], so a scan
// that only checks the new creator can never find them. Never
// remove this address: the old markets, and any bet in them, are
// still on chain under it.
export const OLD_KEEPER_CREATOR = new PublicKey(
  '2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb',
);

// Both creators, new first. The backfill scan checks both, so a
// bet placed before the rotation is repaired just like a new one.
export const KEEPER_CREATORS = [KEEPER_CREATOR, OLD_KEEPER_CREATOR];

export interface Series {
  label: string;
  seconds: number;
  baseId: number;
}

export const SERIES: Series[] = [
  // House mode 1 series. The keeper creates these markets, base ids
  // 5000000 to 8000000, with HOUSE_ENABLED true. Parimutuel series
  // 1000000 to 4000000 still exist on chain but are not shown here.
  { label: '30m', seconds: 1800, baseId: 5000000 },
  { label: '1h', seconds: 3600, baseId: 6000000 },
  { label: '4h', seconds: 14400, baseId: 7000000 },
  { label: '1d', seconds: 86400, baseId: 8000000 },
];

export function epochFor(series: Series, nowSecs: number): number {
  return Math.floor(nowSecs / series.seconds);
}

export function marketIdFor(series: Series, nowSecs: number): bigint {
  return BigInt(series.baseId + epochFor(series, nowSecs));
}

export function closeTsFor(series: Series, nowSecs: number): number {
  return (epochFor(series, nowSecs) + 1) * series.seconds;
}

export function questionFor(series: Series, thresholdUsd: number): string {
  return `Will SOL close above $${thresholdUsd.toFixed(2)} in ${series.label}?`;
}

export function roundThresholdUsd(priceUsd: number): number {
  return Math.max(0.01, Math.round(priceUsd * 100) / 100);
}
