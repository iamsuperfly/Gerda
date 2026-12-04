// Read the live SOL/USD price from Pyth's sponsored push-feed account on
// devnet. No API key needed: the account is read straight from the chain.
// Layout (PriceUpdateV2, verified live 4 Dec 2026):
// discriminator 8, write_authority 32, verification discriminant 1
// (1 = Full), then feed_id 32, price i64, conf u64, exponent i32,
// publish_time i64, prev_publish_time 8, ema_price 8, ema_conf 8,
// posted_slot 8.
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
  };
}

export async function fetchLiveSolPrice(
  connection: Connection,
  account: PublicKey = SOL_USD_PUSH_FEED_ACCOUNT,
): Promise<LivePrice | null> {
  const info = await connection.getAccountInfo(account);
  if (!info || !info.data) return null;
  return parsePriceUpdateV2(Buffer.from(info.data));
}
