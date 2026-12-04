import { PublicKey } from '@solana/web3.js';

export const KEEPER_CREATOR = new PublicKey(
  '2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb',
);

export interface Series {
  label: string;
  seconds: number;
  baseId: number;
}

export const SERIES: Series[] = [
  { label: '30m', seconds: 1800, baseId: 1000000 },
  { label: '1h', seconds: 3600, baseId: 2000000 },
  { label: '4h', seconds: 14400, baseId: 3000000 },
  { label: '1d', seconds: 86400, baseId: 4000000 },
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
