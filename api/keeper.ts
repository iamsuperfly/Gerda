// Vercel serverless keeper for Gerda, devnet only, no real money.
// Called every 5 minutes by cron-job.org, POST /api/keeper with
// header Authorization: Bearer <CRON_SECRET>. The same header is
// what Vercel's own Cron Jobs send, so this endpoint works for
// either caller. Without the secret it returns 401, so nobody on
// the internet can trigger market creation, which costs SOL rent.
//
// This is a port of keeper/recurring.mjs, with two serverless
// changes, both required by the 30 second cron-job.org timeout:
//   1. The Pyth fresh price wait is capped at about 20 seconds.
//      If the price is not fresh yet, the resolve is skipped and
//      the next 5 minute pass retries inside the 10 minute
//      settle window. The keeper is idempotent, deterministic
//      market ids, an existence check before create, and a
//      status check before resolve, so a skipped or cut run is
//      safe to retry.
//   2. The whole pass has a 25 second budget. A transaction
//      that is sent but not confirmed in time is reported as
//      pending, and the next pass sees the market on chain.
//
// The keypair comes from a server only env var,
// DEPLOY_WALLET_SECRET, holding the base58 secret key, never a
// VITE_ var, never in GitHub, never in the bundle, never logged.
// The Helius key comes from HELIUS_API_KEY, same as /api/rpc.
// Supabase is updated through /api/bets with a signed message,
// exactly like the local keeper, so no Supabase key is here.

import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ed25519 } from '@noble/curves/ed25519';

const HELIUS_API_KEY = process.env.HELIUS_API_KEY || '';
const RPC_URL = HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';
const PROGRAM_ID = new PublicKey('13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv');
const USDC_MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const PYTH_FEED_ACCOUNT = new PublicKey('7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
const PYTH_FEED_ID_HEX = 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';
// ETH/USD sponsored push-feed account, shard 0, derived with
// Pyth's own SDK rule and verified live on devnet 5 Dec 2026,
// Step 0, see RUN_LOG.md.
const PYTH_ETH_FEED_ACCOUNT = new PublicKey('42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC');
const PYTH_ETH_FEED_ID_HEX = 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace';
// BTC/USD sponsored push-feed account, shard 0, derived with
// Pyth's own SDK rule and verified live on devnet 5 Dec 2026,
// Step 0, see RUN_LOG.md: BTC $43746.95, 47 seconds old.
const PYTH_BTC_FEED_ACCOUNT = new PublicKey('4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo');
const PYTH_BTC_FEED_ID_HEX = 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43';
const SETTLE_WINDOW_SECS = 600;
const SITE_URL = process.env.GERDA_SITE_URL || 'https://gerda-gold.vercel.app';
// Whole pass budget, under cron-job.org's 30 second cap.
const PASS_BUDGET_MS = 25_000;
// Pyth fresh price wait, capped, about 4 polls at 5 seconds.
const PYTH_WAIT_POLLS = 4;
const PYTH_WAIT_MS = 5_000;

// ETH series, 5 Dec 2026, step 6, ETH first. ETH parimutuel
// bases 11000000 to 14000000, ETH house bases 15000000 to
// 18000000, same ranges as the program, feed_id_for_market_id
// in state.rs. BTC series, 5 Dec 2026, step 6, BTC after ETH:
// BTC parimutuel bases 21000000 to 24000000, BTC house bases
// 25000000 to 28000000. One shared pool for all three assets,
// same as the design: the pool does not care which asset a bet
// was on. Rounding is 2 decimals for ETH, same as SOL, whole
// dollars for BTC.
const SERIES = [
  { label: '30m', seconds: 1800, baseId: 1000000, mode: 0, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '1h', seconds: 3600, baseId: 2000000, mode: 0, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '4h', seconds: 14400, baseId: 3000000, mode: 0, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '1d', seconds: 86400, baseId: 4000000, mode: 0, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '30m', seconds: 1800, baseId: 11000000, mode: 0, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '1h', seconds: 3600, baseId: 12000000, mode: 0, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '4h', seconds: 14400, baseId: 13000000, mode: 0, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '1d', seconds: 86400, baseId: 14000000, mode: 0, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '30m', seconds: 1800, baseId: 21000000, mode: 0, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
  { label: '1h', seconds: 3600, baseId: 22000000, mode: 0, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
  { label: '4h', seconds: 14400, baseId: 23000000, mode: 0, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
  { label: '1d', seconds: 86400, baseId: 24000000, mode: 0, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
];

const HOUSE_SERIES = [
  { label: '30m', seconds: 1800, baseId: 5000000, mode: 1, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '1h', seconds: 3600, baseId: 6000000, mode: 1, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '4h', seconds: 14400, baseId: 7000000, mode: 1, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '1d', seconds: 86400, baseId: 8000000, mode: 1, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '30m', seconds: 1800, baseId: 15000000, mode: 1, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '1h', seconds: 3600, baseId: 16000000, mode: 1, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '4h', seconds: 14400, baseId: 17000000, mode: 1, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '1d', seconds: 86400, baseId: 18000000, mode: 1, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '30m', seconds: 1800, baseId: 25000000, mode: 1, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
  { label: '1h', seconds: 3600, baseId: 26000000, mode: 1, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
  { label: '4h', seconds: 14400, baseId: 27000000, mode: 1, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
  { label: '1d', seconds: 86400, baseId: 28000000, mode: 1, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
];

const HOUSE_ENABLED = true;

// Threshold from the live price: 2 decimals for SOL and ETH,
// whole dollars for BTC.
function thresholdForAsset(asset: string, priceUsd: number): number {
  if (asset === 'BTC') return Math.max(1, Math.round(priceUsd));
  return Math.max(0.01, Math.round(priceUsd * 100) / 100);
}

// Threshold as text in a market question: whole dollars for BTC.
function thresholdTextForAsset(asset: string, thresholdUsd: number): string {
  return asset === 'BTC' ? thresholdUsd.toFixed(0) : thresholdUsd.toFixed(2);
}

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

// Base58 decode, no dependency. Same alphabet as api/bets.ts.
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(s: string): Uint8Array {
  const bytes: number[] = [0];
  for (const ch of s) {
    const v = B58_ALPHABET.indexOf(ch);
    if (v < 0) throw new Error('bad base58');
    let carry = v;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leading = 0;
  for (const ch of s) {
    if (ch !== '1') break;
    leading += 1;
  }
  const out = new Uint8Array(leading + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[leading + i] = bytes[bytes.length - 1 - i];
  return out;
}

function marketPda(creator: PublicKey, id: number): [PublicKey, number] {
  const idBytes = new Uint8Array(8);
  new DataView(idBytes.buffer).setBigUint64(0, BigInt(id), true);
  return PublicKey.findProgramAddressSync(
    [Buffer.from('market'), creator.toBuffer(), idBytes],
    PROGRAM_ID,
  );
}

function vaultPda(market: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('vault'), market.toBuffer()],
    PROGRAM_ID,
  );
}

function borshU64(v: number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(v), true);
  return out;
}
function borshI64(v: number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(v), true);
  return out;
}
function borshString(s: string): Uint8Array {
  const bytes = new TextEncoder().encode(s);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, true);
  out.set(bytes, 4);
  return out;
}
function concatParts(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function instructionData(discriminant: number, ...parts: Uint8Array[]): Buffer {
  const disc = new Uint8Array(1);
  disc[0] = discriminant;
  return Buffer.from(concatParts([disc, ...parts]));
}

function createMarketIx(
  creator: PublicKey,
  id: number,
  question: string,
  thresholdMicroUsd: bigint,
  closeTs: number,
  mode = 0,
): TransactionInstruction {
  const [market] = marketPda(creator, id);
  const [vault] = vaultPda(market);
  const parts = [borshU64(id), borshString(question), borshU64(thresholdMicroUsd), borshI64(closeTs), new Uint8Array([mode])];
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(0, ...parts),
  });
}

function resolveIx(resolver: PublicKey, market: PublicKey, feedAccount: PublicKey = PYTH_FEED_ACCOUNT): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: resolver, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: feedAccount, isSigner: false, isWritable: false },
    ],
    data: instructionData(2),
  });
}

function decodeMarket(data: Uint8Array): any {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    thresholdMicroUsd: d.getBigUint64(200, true),
    closeTs: d.getBigInt64(240, true),
    status: data[288],
    winningSide: data[289],
  };
}

function parsePythPrice(data: Uint8Array, feedIdHex: string = PYTH_FEED_ID_HEX): any {
  const buf = Buffer.from(data);
  if (buf.length < 134) return null;
  if (buf.subarray(0, 8).toString('hex') !== '22f123639d7ef4cd') return null;
  if (buf[40] !== 1) return null;
  const off = 41;
  if (buf.subarray(off, off + 32).toString('hex') !== feedIdHex) return null;
  const price = buf.readBigInt64LE(off + 32);
  const exponent = buf.readInt32LE(off + 48);
  const publishTime = Number(buf.readBigInt64LE(off + 52));
  return { priceUsd: Number(price) * 10 ** exponent, publishTime };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export default async function handler(req: any, res: any): Promise<void> {
  const startedAt = Date.now();
  const timeLeft = (): number => PASS_BUDGET_MS - (Date.now() - startedAt);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    json(res, 405, { error: 'POST only' });
    return;
  }

  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    json(res, 500, { error: 'Keeper not configured' });
    return;
  }
  const auth = req.headers?.authorization;
  if (auth !== `Bearer ${cronSecret}`) {
    json(res, 401, { error: 'Unauthorized' });
    return;
  }

  const walletSecret = process.env.DEPLOY_WALLET_SECRET;
  if (!walletSecret) {
    json(res, 500, { error: 'Keeper wallet not configured' });
    return;
  }

  const logs: any[] = [];
  const created: any[] = [];
  const resolved: any[] = [];
  const skipped: any[] = [];
  const errors: string[] = [];
  const pending: any[] = [];
  const log = (obj: any): void => {
    logs.push(obj);
  };

  async function sendAndConfirmHttps(
    connection: Connection,
    tx: Transaction,
    signers: any[],
    label: string,
  ): Promise<string> {
    const sig = await connection.sendTransaction(tx, signers);
    const deadline = Math.min(Date.now() + 20_000, startedAt + PASS_BUDGET_MS);
    while (Date.now() < deadline) {
      const status = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
      const result = status?.value;
      if (result?.confirmationStatus === 'confirmed' || result?.confirmationStatus === 'finalized') {
        if (result.err) throw new Error(`${label} failed on chain`);
        return sig;
      }
      if (result?.err) throw new Error(`${label} failed on chain`);
      await sleep(2000);
    }
    // Sent but not confirmed in budget. The next pass will see
    // the market on chain, so this is pending, not a failure.
    pending.push({ label, signature: sig });
    throw new Error(`${label} sent but not confirmed in time`);
  }

  async function waitForFreshPythPrice(connection: Connection, closeTs: number, feedAccount: PublicKey = PYTH_FEED_ACCOUNT, feedIdHex: string = PYTH_FEED_ID_HEX): Promise<boolean> {
    for (let i = 0; i < PYTH_WAIT_POLLS; i++) {
      if (timeLeft() < 8000) return false;
      const feedInfo = await connection.getAccountInfo(feedAccount);
      const live = feedInfo ? parsePythPrice(feedInfo.data, feedIdHex) : null;
      if (live && live.publishTime >= closeTs) return true;
      if (i < PYTH_WAIT_POLLS - 1) await sleep(PYTH_WAIT_MS);
    }
    return false;
  }

  async function refreshSupabaseBets(keeper: Keypair, marketAddress: PublicKey): Promise<void> {
    try {
      const timeSecs = Math.floor(Date.now() / 1000);
      const message = `Gerda sign in\nWallet: ${keeper.publicKey.toBase58()}\nTime: ${timeSecs}`;
      const signature = ed25519.sign(new TextEncoder().encode(message), keeper.secretKey.slice(0, 32));
      const r = await fetch(`${SITE_URL}/api/bets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'refresh',
          wallet: keeper.publicKey.toBase58(),
          message,
          signature: Buffer.from(signature).toString('base64'),
          market_address: marketAddress.toBase58(),
        }),
      });
      const data = await r.json().catch(() => null);
      log({ action: 'supabase refresh', market: marketAddress.toBase58(), status: r.status, result: data });
    } catch (e: any) {
      log({ action: 'supabase refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
    }
  }

  async function refreshSupabaseMultis(keeper: Keypair, marketAddress: PublicKey): Promise<void> {
    // After the keeper settles a market, refresh every open
    // multi slip with a leg on that market, so a slip settles
    // in Supabase within one keeper pass, even if the owner
    // never opens /profile. Same signed message as the bets
    // refresh, same 10 minute expiry, checked server side in
    // /api/multi, which only accepts the keeper wallet for
    // this action. Best effort, same as refreshSupabaseBets:
    // a failed refresh is logged, it never fails the pass.
    try {
      const timeSecs = Math.floor(Date.now() / 1000);
      const message = `Gerda sign in\nWallet: ${keeper.publicKey.toBase58()}\nTime: ${timeSecs}`;
      const signature = ed25519.sign(new TextEncoder().encode(message), keeper.secretKey.slice(0, 32));
      const r = await fetch(`${SITE_URL}/api/multi`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'refresh-keeper',
          wallet: keeper.publicKey.toBase58(),
          message,
          signature: Buffer.from(signature).toString('base64'),
          market_address: marketAddress.toBase58(),
        }),
      });
      const data = await r.json().catch(() => null);
      log({ action: 'supabase multi refresh', market: marketAddress.toBase58(), status: r.status, result: data });
    } catch (e: any) {
      log({ action: 'supabase multi refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
    }
  }

  try {
    const now = Math.floor(Date.now() / 1000);
    const connection = new Connection(RPC_URL, 'confirmed');
    const secretBytes = base58Decode(walletSecret.trim());
    if (secretBytes.length !== 64) throw new Error('Keeper wallet secret is not a 64 byte key');
    const keeper = Keypair.fromSecretKey(secretBytes);
    const balance = await connection.getBalance(keeper.publicKey);
    log({ keeper: keeper.publicKey.toBase58(), balanceLamports: balance, balanceSol: balance / 1e9, now });

    // Live price per asset, fetched once per pass. SOL failing
    // aborts the pass, as before. ETH or BTC failing only skips
    // that asset's series, so a stale feed never stops the
    // other assets' markets.
    const feedInfo = await connection.getAccountInfo(PYTH_FEED_ACCOUNT);
    const live = feedInfo ? parsePythPrice(feedInfo.data, PYTH_FEED_ID_HEX) : null;
    if (!live) throw new Error('live SOL price unavailable, aborting this pass');
    const ethFeedInfo = await connection.getAccountInfo(PYTH_ETH_FEED_ACCOUNT);
    const ethLive = ethFeedInfo ? parsePythPrice(ethFeedInfo.data, PYTH_ETH_FEED_ID_HEX) : null;
    if (!ethLive) log({ action: 'live ETH price unavailable, ETH series skipped this pass' });
    const btcFeedInfo = await connection.getAccountInfo(PYTH_BTC_FEED_ACCOUNT);
    const btcLive = btcFeedInfo ? parsePythPrice(btcFeedInfo.data, PYTH_BTC_FEED_ID_HEX) : null;
    if (!btcLive) log({ action: 'live BTC price unavailable, BTC series skipped this pass' });
    const prices: Record<string, any> = { SOL: live, ETH: ethLive, BTC: btcLive };
    log({ livePriceUsd: live.priceUsd, thresholdUsd: thresholdForAsset('SOL', live.priceUsd), publishTime: live.publishTime });
    if (ethLive) log({ asset: 'ETH', livePriceUsd: ethLive.priceUsd, thresholdUsd: thresholdForAsset('ETH', ethLive.priceUsd), publishTime: ethLive.publishTime });
    if (btcLive) log({ asset: 'BTC', livePriceUsd: btcLive.priceUsd, thresholdUsd: thresholdForAsset('BTC', btcLive.priceUsd), publishTime: btcLive.publishTime });

    const activeSeries = HOUSE_ENABLED ? [...SERIES, ...HOUSE_SERIES] : SERIES;
    for (const series of activeSeries) {
      if (timeLeft() < 4000) {
        skipped.push({ series: series.label, action: 'pass budget low, remaining series skipped' });
        break;
      }
      const assetLive = prices[series.asset];
      if (!assetLive) {
        skipped.push({ series: series.label, asset: series.asset, id: series.baseId + Math.floor(now / series.seconds), action: 'skip, live price unavailable for this asset' });
        continue;
      }
      const thresholdUsd = thresholdForAsset(series.asset, assetLive.priceUsd);
      const epoch = Math.floor(now / series.seconds);
      const id = series.baseId + epoch;
      const closeTs = (epoch + 1) * series.seconds;
      const question = `Will ${series.asset} close above $${thresholdTextForAsset(series.asset, thresholdUsd)} in ${series.label}?`;
      const [market] = marketPda(keeper.publicKey, id);
      const info = await connection.getAccountInfo(market);
      if (info) {
        const m = decodeMarket(info.data);
        log({ series: series.label, id, action: 'exists', status: m.status, closeTs: Number(m.closeTs) });
      } else if (closeTs <= now + 600) {
        log({ series: series.label, id, action: 'skip, less than 10 minutes left in this epoch, next epoch will be created' });
        skipped.push({ series: series.label, id, action: 'skip, less than 10 minutes left' });
      } else {
        const tx = new Transaction().add(
          createMarketIx(keeper.publicKey, id, question, BigInt(Math.round(thresholdUsd * 1000000)), closeTs, series.mode),
        );
        try {
          const sig = await sendAndConfirmHttps(connection, tx, [keeper], 'CreateMarket');
          log({ series: series.label, id, action: 'created', question, closeTs, signature: sig });
          created.push({ series: series.label, asset: series.asset, id, mode: series.mode, signature: sig });
        } catch (e: any) {
          if (String(e.message).includes('not confirmed in time')) {
            created.push({ series: series.label, asset: series.asset, id, mode: series.mode, pending: true });
          } else {
            errors.push(`CreateMarket ${series.label} ${id}: ${e.message}`);
            log({ series: series.label, id, action: 'create failed', error: String(e.message) });
          }
        }
      }

      const prevEpoch = epoch - 1;
      const prevId = series.baseId + prevEpoch;
      const prevClose = (prevEpoch + 1) * series.seconds;
      const [prevMarket] = marketPda(keeper.publicKey, prevId);
      const prevInfo = await connection.getAccountInfo(prevMarket);
      if (!prevInfo) {
        log({ series: series.label, id: prevId, action: 'previous market does not exist, nothing to settle' });
        continue;
      }
      const prev = decodeMarket(prevInfo.data);
      if (prev.status !== 0) {
        log({ series: series.label, id: prevId, action: 'previous market already settled', status: prev.status });
        continue;
      }
      if (now < Number(prev.closeTs) || now > Number(prev.closeTs) + SETTLE_WINDOW_SECS) {
        log({ series: series.label, id: prevId, action: 'previous market not in settle window', closeTs: Number(prev.closeTs) });
        continue;
      }
      if (timeLeft() < 8000) {
        skipped.push({ series: series.label, id: prevId, action: 'resolve skipped, pass budget low, next pass retries' });
        continue;
      }
      const fresh = await waitForFreshPythPrice(connection, Number(prev.closeTs), series.feedAccount, series.feedIdHex);
      if (!fresh) {
        log({ series: series.label, id: prevId, action: 'resolve skipped, closing price not ready yet, next pass retries' });
        skipped.push({ series: series.label, id: prevId, action: 'resolve skipped, closing price not ready yet' });
        continue;
      }
      try {
        const tx = new Transaction().add(resolveIx(keeper.publicKey, prevMarket, series.feedAccount));
        const sig = await sendAndConfirmHttps(connection, tx, [keeper], 'Resolve');
        log({ series: series.label, id: prevId, action: 'resolved', signature: sig });
        resolved.push({ series: series.label, asset: series.asset, id: prevId, signature: sig });
        await refreshSupabaseBets(keeper, prevMarket);
        // Multi slips with a leg on this market settle in
        // Supabase now, not only when the owner opens /profile.
        // Best effort, and skipped if the pass budget is low,
        // the next pass retries it, same as the bets refresh.
        if (timeLeft() >= 8000) {
          await refreshSupabaseMultis(keeper, prevMarket);
        } else {
          skipped.push({ series: series.label, id: prevId, action: 'multi refresh skipped, pass budget low, next pass retries' });
        }
      } catch (e: any) {
        if (String(e.message).includes('not confirmed in time')) {
          resolved.push({ series: series.label, asset: series.asset, id: prevId, pending: true });
        } else {
          errors.push(`Resolve ${series.label} ${prevId}: ${e.message}`);
          log({ series: series.label, id: prevId, action: 'resolve failed', error: String(e.message) });
        }
      }
    }

    json(res, 200, {
      ok: errors.length === 0,
      keeper: 'set',
      created,
      resolved,
      skipped,
      pending,
      errors,
      logs,
      elapsedMs: Date.now() - startedAt,
    });
  } catch (e: any) {
    json(res, 500, { ok: false, error: String(e && e.message ? e.message : e), logs, elapsedMs: Date.now() - startedAt });
  }
}
