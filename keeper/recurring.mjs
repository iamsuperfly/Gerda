import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

// Gerda recurring market keeper, devnet only, no real money.
// No program change was needed. The deployed program already takes
// id, question, threshold and close time in CreateMarket, so the
// keeper creates recurring markets off chain with deterministic ids.
// One series per duration. Each series is a chain of markets that
// start on aligned epoch boundaries, so the id is the same every
// time the keeper runs, and a second run can never create a duplicate.
//
// Id layout, per series:
//   House odds, mode 1: 30m base 5000000, 1h base 6000000,
//   4h base 7000000, 1d base 8000000.
//   id = base + floor(now / duration)
//   close = (epoch + 1) * duration
//   question = Will SOL close above $X in 30m / 1h / 4h / 1d?
//   threshold X = live SOL price at creation, to two decimals.
//
// Run: npm run dry (no transactions) or npm start (one pass, then exit).
// Schedule it every 5 minutes. Each market costs rent for the market
// account plus the vault token account, about 0.005 SOL per market,
// paid from the deploy wallet. That is the recurring cost to watch.
//
// Settle-only mode, 5 Dec 2026: node keeper/recurring.mjs
// --settle-only [--dry-run]. A dedicated pass that runs in the
// first seconds after a close, because the program only accepts
// a price published within the pin after close, 90 seconds for
// SOL and BTC, 360 for ETH (SETTLE_PIN_SECS), and the keeper
// must send the first price it
// observes promptly, the first Resolve sent wins. It never
// creates markets, never fetches realised vol, and only handles
// markets that closed in the last 45 seconds. Older markets are
// left to the 5 minute pass and CancelStale. Same shape as the
// Vercel api/keeper.ts ?mode=settle pass: wait once per feed,
// send every ready Resolve in parallel, confirm in one batched
// sweep.

const HELIUS_API_KEY = process.env.HELIUS_API_KEY || (() => {
  try {
    const p = path.join(__dirname, '..', 'hidden_files', 'helius-rpc-url.txt');
    return fs.readFileSync(p, 'utf8').trim();
  } catch { return ''; }
})();
const RPC_URL = HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';
const RPC_URL_FALLBACK = 'https://api.devnet.solana.com';
const PROGRAM_ID = new PublicKey('13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv');
const USDC_MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const PYTH_FEED_ACCOUNT = new PublicKey('7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
const PYTH_FEED_ID_HEX = 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';
// ETH/USD sponsored push-feed account, shard 1, verified live on
// devnet 5 Dec 2026. Shard 0 stalled the same day, last publish
// 17:20:32 WAT, about 4h45m stale, and published nothing real in
// over 4 hours at a 6 Dec check, so shard 1 is the only ETH feed.
// Shard 1 publishes slowly, about every 311 seconds, median gap
// 308, max 318 measured live 6 Dec 2026, which is why ETH gets
// the wider 360 second pin below.
const PYTH_ETH_FEED_ACCOUNT = new PublicKey('4Ruku1Seg5iaUQT9pQmbfR9RB1r4iYWmiZhrh9A2idwo');
const PYTH_ETH_FEED_ID_HEX = 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace';
// BTC/USD sponsored push-feed account, shard 0, verified live on
// devnet 5 Dec 2026, Step 0, see RUN_LOG.md: BTC $43746.95, 47 seconds old.
const PYTH_BTC_FEED_ACCOUNT = new PublicKey('4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo');
const PYTH_BTC_FEED_ID_HEX = 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43';
const SETTLE_WINDOW_SECS = 600;
// Settlement pinning, time-bound rule, 5 Dec 2026, ETH
// widened 6 Dec 2026: a price settles only when published in
// [close, close + pin], pin 90 seconds for SOL and BTC, 360
// for ETH. The old
// prev_publish_time rule is gone, it stranded about 97 percent
// of markets, because prev_publish_time is a Pythnet field about
// 1 second before publish_time, not the previous update of the
// Solana feed account. See program/src/oracle.rs.
// ETH pin, 6 Dec 2026: 360 seconds. The ETH feed publishes
// about every 311 seconds, so a 90 second pin caught only 4
// of 17 ETH closes, 24 percent. 360 covers the worst gap seen,
// 318 seconds. SOL and BTC publish every 1 to 2 seconds, so
// they stay on 90. Same rule as the program, see
// settle_pin_secs_for_feed in program/src/state.rs.
const SETTLE_PIN_SECS = 90;
const SETTLE_PIN_SECS_ETH = 360;
function settlePinSecsForFeed(feedIdHex) {
  return feedIdHex === PYTH_ETH_FEED_ID_HEX ? SETTLE_PIN_SECS_ETH : SETTLE_PIN_SECS;
}
const SITE_URL = process.env.GERDA_SITE_URL || 'https://gerda-gold.vercel.app';

// ETH series, 5 Dec 2026, step 6, ETH first. ETH bases 15000000
// to 18000000, same ranges as the program, feed_id_for_market_id
// in state.rs. BTC series, 5 Dec 2026, step 6, BTC after ETH:
// BTC bases 25000000 to 28000000. One shared pool for all three
// assets. Rounding is 2 decimals for ETH, same as SOL, whole
// dollars for BTC. Every series is house odds, mode 1.
// Every series is house odds, mode 1.
const SERIES = [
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

// Threshold from the live price: 2 decimals for SOL and ETH,
// whole dollars for BTC.
function thresholdForAsset(asset, priceUsd) {
  if (asset === 'BTC') return Math.max(1, Math.round(priceUsd));
  return Math.max(0.01, Math.round(priceUsd * 100) / 100);
}

// Threshold as text in a market question: whole dollars for BTC.
function thresholdTextForAsset(asset, thresholdUsd) {
  return asset === 'BTC' ? thresholdUsd.toFixed(0) : thresholdUsd.toFixed(2);
}

// Realised vol, Realised vol fix 1 and the horizon fix, 5 Dec 2026:
// sigma is a blend, not one window. The short window is the
// last 60 one minute candles, the long window is the last 168
// one hour candles (7 days). Blend is 25 percent short plus 75
// percent long. Why: the 60 minute window alone is pro-cyclical,
// in a crash hour it prices crash vol into the next 30 minutes
// and flattens every market toward even money. The review example,
// spot 55.89, threshold 55.13, 18m32s left: short vol alone
// gives Yes 1.12x, the blend gives Yes 1.01x and No about
// 22x, close to the fair 1.02x / 31x. The long window alone
// would give Yes 1.01x and No capped at 50x, too extreme the
// other way, so the blend keeps both horizons in the price.
// Binance.us first, Binance.com second, Bitget third, Bybit
// fourth, CoinGecko is never used for vol, it lags. Floor 50
// bps (0.5 percent per hour) so a flat hour does not make odds
// extreme, ceiling 200 bps (2.0 percent per hour, 187 percent
// annualised) so a spike cannot flatten every market to even
// money; the old 800 bps ceiling never bound on anything real.
// On any fetch failure the hardcoded sigma for the asset,
// clamped to the ceiling, is the fallback, SOL 200, ETH 100,
// BTC 80 bps, and the pass never stops. Fetched once per asset
// per keeper pass and cached for all four durations of that
// asset, so a pass does 6 candle fetches, not 24.
const REALISED_VOL_SHORT_CANDLES = 60;
const REALISED_VOL_LONG_CANDLES = 168;
const REALISED_VOL_SHORT_WEIGHT = 0.25;
const REALISED_VOL_MIN_BPS = 50;
const REALISED_VOL_MAX_BPS = 200;
const REALISED_VOL_FALLBACK_BPS = { SOL: 300, ETH: 100, BTC: 80 };
function bpsFromCloses(closes, returnsPerHour) {
  const ok = closes.filter((v) => Number.isFinite(v) && v > 0);
  if (ok.length < 30) return null;
  const rets = [];
  for (let i = 1; i < ok.length; i++) rets.push(Math.log(ok[i] / ok[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length - 1);
  const sigmaHourly = Math.sqrt(variance) * Math.sqrt(returnsPerHour);
  return sigmaHourly * 10000;
}
function clampVolBps(bps) {
  return Math.round(Math.min(REALISED_VOL_MAX_BPS, Math.max(REALISED_VOL_MIN_BPS, bps)));
}
async function fetchCloses(url) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return null;
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  } catch {
    return null;
  }
}
async function fetchRealisedVolBps(asset) {
  const symbol = `${asset}USDT`;
  const fallback = Math.min(REALISED_VOL_FALLBACK_BPS[asset] ?? 300, REALISED_VOL_MAX_BPS);
  const sources = [
    { name: 'binance.us', short: `https://api.binance.us/api/v3/klines?symbol=${symbol}&interval=1m&limit=${REALISED_VOL_SHORT_CANDLES + 1}`, long: `https://api.binance.us/api/v3/klines?symbol=${symbol}&interval=1h&limit=${REALISED_VOL_LONG_CANDLES + 1}`, closes: (d) => (Array.isArray(d) ? d : []).map((c) => Number(c[4])) },
    { name: 'binance.com', short: `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1m&limit=${REALISED_VOL_SHORT_CANDLES + 1}`, long: `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1h&limit=${REALISED_VOL_LONG_CANDLES + 1}`, closes: (d) => (Array.isArray(d) ? d : []).map((c) => Number(c[4])) },
    { name: 'bitget', short: `https://api.bitget.com/api/v2/spot/market/candles?symbol=${symbol}&granularity=1min&limit=${REALISED_VOL_SHORT_CANDLES + 1}`, long: `https://api.bitget.com/api/v2/spot/market/candles?symbol=${symbol}&granularity=1h&limit=${REALISED_VOL_LONG_CANDLES + 1}`, closes: (d) => (Array.isArray(d?.data) ? d.data : []).map((c) => Number(c[4])) },
    { name: 'bybit', short: `https://api.bybit.com/v5/market/kline?category=spot&symbol=${symbol}&interval=1&limit=${REALISED_VOL_SHORT_CANDLES + 1}`, long: `https://api.bybit.com/v5/market/kline?category=spot&symbol=${symbol}&interval=60&limit=${REALISED_VOL_LONG_CANDLES + 1}`, closes: (d) => (Array.isArray(d?.result?.list) ? [...d.result.list].reverse() : []).map((c) => Number(c[4])) },
  ];
  for (const src of sources) {
    const shortData = await fetchCloses(src.short);
    const longData = await fetchCloses(src.long);
    const shortBps = shortData === null ? null : bpsFromCloses(src.closes(shortData), 60);
    const longBps = longData === null ? null : bpsFromCloses(src.closes(longData), 1);
    if (shortBps === null && longBps === null) continue;
    if (shortBps !== null && longBps !== null) return { bps: clampVolBps(REALISED_VOL_SHORT_WEIGHT * shortBps + (1 - REALISED_VOL_SHORT_WEIGHT) * longBps), source: src.name };
    return { bps: clampVolBps((shortBps ?? longBps)), source: `${src.name}-partial` };
  }
  return { bps: fallback, source: 'fallback' };
}
async function fetchRealisedVols() {
  const out = {};
  for (const asset of ['SOL', 'ETH', 'BTC']) out[asset] = await fetchRealisedVolBps(asset);
  return out;
}
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KEYPAIR_PATH = path.join(__dirname, '..', 'hidden_files', 'deploy-wallet-v2.json');

function log(obj) {
  console.log(JSON.stringify(obj));
}

function marketPda(creator, id) {
  const idBytes = new Uint8Array(8);
  new DataView(idBytes.buffer).setBigUint64(0, BigInt(id), true);
  return PublicKey.findProgramAddressSync(
    [Buffer.from('market'), creator.toBuffer(), idBytes],
    PROGRAM_ID,
  );
}

function vaultPda(market) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('vault'), market.toBuffer()],
    PROGRAM_ID,
  );
}

function borshU64(v) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(v), true);
  return out;
}
function borshU32(v) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, v, true);
  return out;
}
function borshI64(v) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(v), true);
  return out;
}
function borshString(s) {
  const bytes = new TextEncoder().encode(s);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, true);
  out.set(bytes, 4);
  return out;
}
function concatParts(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function instructionData(discriminant, ...parts) {
  // Borsh 0.10 serializes an enum discriminant as 1 byte, not 4.
  // Sending 4 bytes misaligns every field after it, the program reads
  // a huge string length and panics with out of memory.
  const disc = new Uint8Array(1);
  disc[0] = discriminant;
  return Buffer.from(concatParts([disc, ...parts]));
}

function createMarketIx(creator, id, question, thresholdMicroUsd, closeTs, mode = 1, sigmaBps = 0) {
  const [market] = marketPda(creator, id);
  const [vault] = vaultPda(market);
  // The program requires the trailing mode byte, always 1,
  // house odds. Omitting it fails with invalid instruction data.
  const parts = [borshU64(id), borshString(question), borshU64(thresholdMicroUsd), borshI64(closeTs), new Uint8Array([mode]), borshU32(sigmaBps)];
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

function resolveIx(resolver, market, feedAccount = PYTH_FEED_ACCOUNT) {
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

function decodeMarket(data) {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    thresholdMicroUsd: d.getBigUint64(200, true),
    closeTs: d.getBigInt64(240, true),
    status: data[288],
    winningSide: data[289],
  };
}

function parsePythPrice(data, feedIdHex = PYTH_FEED_ID_HEX) {
  const buf = Buffer.from(data);
  if (buf.length < 134) return null;
  if (buf.subarray(0, 8).toString('hex') !== '22f123639d7ef4cd') return null;
  if (buf[40] !== 1) return null;
  const off = 41;
  if (buf.subarray(off, off + 32).toString('hex') !== feedIdHex) return null;
  const price = buf.readBigInt64LE(off + 32);
  const exponent = buf.readInt32LE(off + 48);
  const publishTime = Number(buf.readBigInt64LE(off + 52));
  const prevPublishTime = Number(buf.readBigInt64LE(off + 60));
  return { priceUsd: Number(price) * 10 ** exponent, publishTime, prevPublishTime };
}

async function sendAndConfirmHttps(connection, tx, signers, label) {
  // Confirm by polling over HTTPS, never a websocket. Websocket
  // confirmation fails in this VM, and the old code then reported a
  // timeout even though the transaction had landed.
  const sig = await connection.sendTransaction(tx, signers);
  const deadline = Date.now() + 60 * 1000;
  while (Date.now() < deadline) {
    const status = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
    const result = status?.value;
    if (result?.confirmationStatus === 'confirmed' || result?.confirmationStatus === 'finalized') {
      if (result.err) throw new Error(`${label} failed on chain`);
      return sig;
    }
    if (result?.err) throw new Error(`${label} failed on chain`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${label} confirmation timed out`);
}

async function waitForFreshPythPrice(connection, closeTs, feedAccount = PYTH_FEED_ACCOUNT, feedIdHex = PYTH_FEED_ID_HEX, polls = 120, intervalMs = 5000, pinSecs = settlePinSecsForFeed(feedIdHex)) {
  // Settlement pinning, time-bound rule, 5 Dec 2026, ETH
  // widened 6 Dec 2026: wait for the first price published
  // at or after close, and send it promptly, the first Resolve
  // sent wins. Returns 'ready' when the feed account holds a
  // price published in [close, close + pin], pin 90 seconds
  // for SOL and BTC, 360 for ETH, 'missed' when the feed has
  // already moved past that window, so the first price after
  // close has already passed and no later price can settle
  // the market, Resolve must not be sent, 'timeout' when no
  // price at or after close appeared in the wait. The push
  // feed updates about every 40 to 65 seconds, so the price
  // right after close is usually still from before close.
  // Settle-only mode calls this with 10 polls at 2 seconds,
  // about 20 seconds, so a first price that publishes up to
  // about 25 seconds after close is still caught, and a later
  // first price, up to the pin after close, is caught by the
  // 5 minute pass while it is still inside the window.
  for (let i = 0; i < polls; i++) {
    const feedInfo = await connection.getAccountInfo(feedAccount);
    const live = feedInfo ? parsePythPrice(feedInfo.data, feedIdHex) : null;
    if (live && live.publishTime >= closeTs) {
      if (live.publishTime <= closeTs + pinSecs) return 'ready';
      return 'missed';
    }
    if (i < polls - 1) await new Promise((r) => setTimeout(r, intervalMs));
  }
  return 'timeout';
}

// Settle-only mode, 5 Dec 2026. Only markets that closed in
// the last 45 seconds are handled, older markets are left to
// the 5 minute pass and CancelStale. 45, not 30: the job fires
// at :00 or :30 and the request usually lands 2 to 5 seconds
// after the minute, so 45 tolerates up to about 15 seconds of
// firing latency and still only catches the market that just
// closed. The Pyth wait itself decides ready versus missed.
const SETTLE_FRESH_SECS = 45;
const SETTLE_WAIT_POLLS = 10;
const SETTLE_WAIT_MS = 2000;

async function refreshSupabaseBets(keeper, marketAddress) {
  // After the keeper settles a market, tell the server to read
  // the market from the chain and update the saved bets. The
  // keeper signs the same short message a wallet signs, with its
  // own key, and the server checks the signature. The result
  // comes from the chain, never from the keeper, so a bad call
  // cannot lie about who won. This never touches Supabase
  // directly, and no Supabase key is in this file. Best effort:
  // a failed refresh is logged, it never fails the keeper pass.
  try {
    const timeSecs = Math.floor(Date.now() / 1000);
    const message = `Gerda sign in\nWallet: ${keeper.publicKey.toBase58()}\nTime: ${timeSecs}`;
    // Keypair has no .sign method in @solana/web3.js 1.99, and
    // web3.js exports no nacl, so sign with @noble/curves, the
    // ed25519 implementation web3.js itself depends on. The
    // secret key is 64 bytes, seed plus public key, ed25519.sign
    // takes the 32 byte seed. Same message /api/bets expects,
    // ed25519, 10 minute expiry, checked server side.
    const signature = ed25519.sign(new TextEncoder().encode(message), keeper.secretKey.slice(0, 32));
    const res = await fetch(`${SITE_URL}/api/bets`, {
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
    const data = await res.json().catch(() => null);
    log({ action: 'supabase refresh', market: marketAddress.toBase58(), status: res.status, result: data });
  } catch (e) {
    log({ action: 'supabase refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
  }
}

async function refreshSupabaseMultis(keeper, marketAddress) {
  // Local keeper mirror of the Vercel keeper multi refresh.
  // After the keeper settles a market, refresh every open
  // multi slip with a leg on that market, so a slip settles
  // in Supabase within one keeper pass, even if the owner
  // never opens /profile. Same signed message as the bets
  // refresh, checked server side in /api/multi, which only
  // accepts the keeper wallet for this action. Best effort:
  // a failed refresh is logged, it never fails the pass.
  try {
    const timeSecs = Math.floor(Date.now() / 1000);
    const message = `Gerda sign in\nWallet: ${keeper.publicKey.toBase58()}\nTime: ${timeSecs}`;
    const signature = ed25519.sign(new TextEncoder().encode(message), keeper.secretKey.slice(0, 32));
    const res = await fetch(`${SITE_URL}/api/multi`, {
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
    const data = await res.json().catch(() => null);
    log({ action: 'supabase multi refresh', market: marketAddress.toBase58(), status: res.status, result: data });
  } catch (e) {
    log({ action: 'supabase multi refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
  }
}

async function settleOnlyPass(connection, keeper, dryRun) {
  // Settle-only pass, 5 Dec 2026. No creation, no realised vol,
  // no live price fetch: the Pyth wait reads the feed accounts
  // directly. Only markets that closed in the last
  // SETTLE_FRESH_SECS seconds are handled. All closes land on
  // :00 or :30, so at most two close times are fresh in a run:
  // the just-closed one, and, at :30, the :00 close from 30
  // seconds ago, which gets a second chance if its first price
  // published late and is still current. Same shape as the
  // Vercel api/keeper.ts ?mode=settle pass.
  // cron-job.org may start a job a few seconds early. If the
  // next close is less than 10 seconds away, wait until 2
  // seconds after it, so the pass settles the market that just
  // closed instead of no-op-ing on the previous one.
  let now = Math.floor(Date.now() / 1000);
  {
    let nextClose = Infinity;
    for (const series of SERIES) {
      const boundary = (Math.floor(now / series.seconds) + 1) * series.seconds;
      if (boundary < nextClose) nextClose = boundary;
    }
    const untilClose = nextClose - now;
    if (untilClose > 0 && untilClose <= 10) {
      log({ mode: 'settle-only', action: 'job started just before a close, waiting for it', nextCloseTs: nextClose, waitSecs: untilClose + 2 });
      await new Promise((r) => setTimeout(r, (untilClose + 2) * 1000));
      now = Math.floor(Date.now() / 1000);
    }
  }
  const fresh = [];
  for (const series of SERIES) {
    const epoch = Math.floor(now / series.seconds);
    const prevEpoch = epoch - 1;
    const prevId = series.baseId + prevEpoch;
    const prevClose = (prevEpoch + 1) * series.seconds;
    const age = now - prevClose;
    if (age < 0 || age > SETTLE_FRESH_SECS) {
      log({ mode: 'settle-only', series: series.label, asset: series.asset, id: prevId, action: 'settle skipped, market did not close in the last 45 seconds', closeTs: prevClose, ageSecs: age });
      continue;
    }
    const [prevMarket] = marketPda(keeper.publicKey, prevId);
    fresh.push({ series, prevId, prevClose, prevMarket });
  }
  if (fresh.length === 0) {
    log({ mode: 'settle-only', action: 'no market closed in the last 45 seconds, nothing to settle' });
    return;
  }
  // Settle phase, 6 Dec 2026, per-feed, same fix as the full
  // pass after the 05:00 close: waiting for all feeds first,
  // then sending, held the SOL and BTC resolves behind the
  // slow ETH wait at the 06:00 close, so the settle job sent
  // nothing and the 5 minute pass settled them 51 seconds
  // after close. The program reads the price account as it
  // stands when the Resolve lands, not the price the keeper
  // waited for, so a Resolve must go out promptly after its
  // own feed is ready. Each feed now runs its own task:
  // wait, then immediately check its own markets and send
  // its own resolves, all feed tasks in parallel. A slow
  // feed can no longer delay another feed's Resolve. Sends
  // go out in parallel and one batched sweep confirms them.
  // This replaces the earlier parallel-wait version, which
  // still held every Resolve until the slowest feed had been
  // waited for.
  const waitKeys = [...new Map(fresh.map((f) => [`${f.series.feedAccount.toBase58()}:${f.prevClose}`, { feedAccount: f.series.feedAccount, feedIdHex: f.series.feedIdHex, closeTs: f.prevClose }])).values()];
  const sent = [];
  await Promise.all(waitKeys.map(async (w) => {
    const key = `${w.feedAccount.toBase58()}:${w.closeTs}`;
    const group = fresh.filter((f) => `${f.series.feedAccount.toBase58()}:${f.prevClose}` === key);
    const result = await waitForFreshPythPrice(connection, w.closeTs, w.feedAccount, w.feedIdHex, SETTLE_WAIT_POLLS, SETTLE_WAIT_MS);
    log({ mode: 'settle-only', action: 'pyth wait done', feed: w.feedAccount.toBase58(), closeTs: w.closeTs, result });
    if (result === 'missed') {
      for (const f of group) log({ mode: 'settle-only', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'resolve skipped, the first price after close has already passed, market cannot settle now' });
      return;
    }
    if (result !== 'ready') {
      for (const f of group) log({ mode: 'settle-only', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'resolve skipped, closing price not ready yet' });
      return;
    }
    await Promise.all(group.map(async (f) => {
      const prevInfo = await connection.getAccountInfo(f.prevMarket);
      if (!prevInfo) {
        log({ mode: 'settle-only', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'previous market does not exist, nothing to settle' });
        return;
      }
      const prev = decodeMarket(prevInfo.data);
      if (prev.status !== 0) {
        log({ mode: 'settle-only', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'previous market already settled', status: prev.status });
        return;
      }
      if (dryRun) {
        log({ mode: 'settle-only', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'would resolve', dryRun: true });
        return;
      }
      try {
        const tx = new Transaction().add(resolveIx(keeper.publicKey, f.prevMarket, f.series.feedAccount));
        const sig = await connection.sendTransaction(tx, [keeper]);
        sent.push({ ...f, signature: sig });
        log({ mode: 'settle-only', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'resolve sent', signature: sig });
      } catch (e) {
        log({ mode: 'settle-only', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'resolve failed', error: String(e && e.message ? e.message : e) });
      }
    }));
  }));
  if (dryRun) return;
  // Confirm the sent Resolves in one batched sweep. A sent
  // but unconfirmed Resolve is pending, not a failure: the
  // next pass sees the market on chain.
  let remaining = sent.map((s) => s.signature);
  const failedSigs = new Set();
  const confirmDeadline = Date.now() + 8000;
  while (remaining.length > 0 && Date.now() < confirmDeadline) {
    const statuses = await connection.getSignatureStatuses(remaining, { searchTransactionHistory: true });
    const next = [];
    for (let i = 0; i < remaining.length; i++) {
      const st = statuses?.value?.[i];
      if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') {
        if (st.err) {
          failedSigs.add(remaining[i]);
          const s = sent.find((x) => x.signature === remaining[i]);
          if (s) log({ mode: 'settle-only', series: s.series.label, asset: s.series.asset, id: s.prevId, action: 'resolve failed on chain', signature: s.signature });
        }
      } else if (st?.err) {
        failedSigs.add(remaining[i]);
        const s = sent.find((x) => x.signature === remaining[i]);
        if (s) log({ mode: 'settle-only', series: s.series.label, asset: s.series.asset, id: s.prevId, action: 'resolve failed on chain', signature: s.signature });
      } else {
        next.push(remaining[i]);
      }
    }
    remaining = next;
    if (remaining.length > 0) await new Promise((r) => setTimeout(r, 1000));
  }
  const confirmedSet = new Set(sent.map((s) => s.signature).filter((sig) => !remaining.includes(sig) && !failedSigs.has(sig)));
  const resolvedMarkets = [];
  for (const s of sent) {
    if (failedSigs.has(s.signature)) continue;
    if (confirmedSet.has(s.signature)) {
      log({ mode: 'settle-only', series: s.series.label, asset: s.series.asset, id: s.prevId, action: 'resolved', signature: s.signature });
      resolvedMarkets.push(s);
    } else {
      log({ mode: 'settle-only', series: s.series.label, asset: s.series.asset, id: s.prevId, action: 'resolve sent but not confirmed in time', signature: s.signature });
    }
  }
  // Supabase refreshes for the resolved markets, in parallel,
  // best effort. A failed refresh never fails the pass.
  if (resolvedMarkets.length > 0) {
    await Promise.allSettled(resolvedMarkets.map(async (s) => {
      await refreshSupabaseBets(keeper, s.prevMarket);
      await refreshSupabaseMultis(keeper, s.prevMarket);
    }));
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const settleOnly = process.argv.includes('--settle-only');
  const now = Math.floor(Date.now() / 1000);
  const connection = new Connection(RPC_URL, 'confirmed');
  const secret = JSON.parse(fs.readFileSync(KEYPAIR_PATH, 'utf8'));
  const keeper = Keypair.fromSecretKey(Uint8Array.from(secret));
  const balance = await connection.getBalance(keeper.publicKey);
  log({ keeper: keeper.publicKey.toBase58(), balanceLamports: balance, balanceSol: balance / 1e9, dryRun, settleOnly, now });

  if (settleOnly) {
    await settleOnlyPass(connection, keeper, dryRun);
    return;
  }

  // Live price per asset, fetched once per pass. SOL failing
  // aborts the pass, as before. ETH or BTC failing only skips
  // that asset's series, so a stale feed never stops the other
  // assets' markets.
  const feedInfo = await connection.getAccountInfo(PYTH_FEED_ACCOUNT);
  const live = feedInfo ? parsePythPrice(feedInfo.data, PYTH_FEED_ID_HEX) : null;
  if (!live) {
    log({ error: 'live SOL price unavailable, aborting this pass' });
    process.exit(1);
  }
  const ethFeedInfo = await connection.getAccountInfo(PYTH_ETH_FEED_ACCOUNT);
  const ethLive = ethFeedInfo ? parsePythPrice(ethFeedInfo.data, PYTH_ETH_FEED_ID_HEX) : null;
  if (!ethLive) log({ action: 'live ETH price unavailable, ETH series skipped this pass' });
  const btcFeedInfo = await connection.getAccountInfo(PYTH_BTC_FEED_ACCOUNT);
  const btcLive = btcFeedInfo ? parsePythPrice(btcFeedInfo.data, PYTH_BTC_FEED_ID_HEX) : null;
  if (!btcLive) log({ action: 'live BTC price unavailable, BTC series skipped this pass' });
  const prices = { SOL: live, ETH: ethLive, BTC: btcLive };
  log({ livePriceUsd: live.priceUsd, thresholdUsd: thresholdForAsset('SOL', live.priceUsd), publishTime: live.publishTime });
  if (ethLive) log({ asset: 'ETH', livePriceUsd: ethLive.priceUsd, thresholdUsd: thresholdForAsset('ETH', ethLive.priceUsd), publishTime: ethLive.publishTime });
  if (btcLive) log({ asset: 'BTC', livePriceUsd: btcLive.priceUsd, thresholdUsd: thresholdForAsset('BTC', btcLive.priceUsd), publishTime: btcLive.publishTime });
  // Realised vol, Realised vol fix 1: once per asset per pass, cached
  // for all four durations. A failed fetch falls back to the
  // hardcoded sigma for that asset, never stops the pass.
  const vols = await fetchRealisedVols();
  log({ action: 'realised vol', vols });
  const activeSeries = SERIES;
  log({ series: activeSeries.map((s) => `${s.label}:${s.baseId}:mode${s.mode}:${s.asset}`) });
  const settleCandidates = [];

  for (const series of activeSeries) {
    const assetLive = prices[series.asset];
    if (!assetLive) {
      log({ series: series.label, asset: series.asset, action: 'skip, live price unavailable for this asset' });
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
    } else if (dryRun) {
      log({ series: series.label, id, mode: series.mode, action: 'would create', question, closeTs });
    } else {
      const tx = new Transaction().add(
        createMarketIx(keeper.publicKey, id, question, BigInt(Math.round(thresholdUsd * 1000000)), closeTs, series.mode, vols[series.asset]?.bps ?? 0),
      );
      const sig = await sendAndConfirmHttps(connection, tx, [keeper], 'CreateMarket');
      log({ series: series.label, id, action: 'created', question, closeTs, signature: sig });
    }

    const prevEpoch = epoch - 1;
    const prevId = series.baseId + prevEpoch;
    const prevClose = prevEpoch + 1 > 0 ? (prevEpoch + 1) * series.seconds : 0;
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
    if (dryRun) {
      log({ series: series.label, id: prevId, action: 'would resolve' });
      continue;
    }
    settleCandidates.push({ series, prevId, prevMarket, prevClose: Number(prev.closeTs) });
  }

  // Settle phase, 6 Dec 2026, revised after the 05:00 close:
  // waiting for all feeds first, then resolving one at a time,
  // stranded BTC. The BTC wait finished seconds after close,
  // but its Resolve was sent minutes later, after the ETH wait
  // and the SOL and ETH resolves, by which time the BTC feed
  // account held a price published past close+90, so the program
  // rejected all three BTC markets with SettlementWindowPassed.
  // The program reads the price account as it stands when the
  // Resolve lands, not the price the keeper waited for, so a
  // Resolve must go out promptly after its own feed is ready.
  // Each feed now runs its own task: wait, then immediately send
  // its resolves, all feed tasks in parallel. A slow feed can no
  // longer delay another feed's Resolve. Sends go out in
  // parallel and one batched sweep confirms them, same as the
  // settle-only pass. This replaces the earlier parallel-wait
  // version, which still held every Resolve until the slowest
  // feed had been waited for.
  const waitKeys = [...new Map(settleCandidates.map((c) => [`${c.series.feedAccount.toBase58()}:${c.prevClose}`, { feedAccount: c.series.feedAccount, feedIdHex: c.series.feedIdHex, closeTs: c.prevClose }])).values()];
  const sent = [];
  await Promise.all(waitKeys.map(async (w) => {
    const key = `${w.feedAccount.toBase58()}:${w.closeTs}`;
    const group = settleCandidates.filter((c) => `${c.series.feedAccount.toBase58()}:${c.prevClose}` === key);
    const result = await waitForFreshPythPrice(connection, w.closeTs, w.feedAccount, w.feedIdHex);
    log({ action: 'pyth wait done', feed: w.feedAccount.toBase58(), closeTs: w.closeTs, result });
    if (result === 'missed') {
      for (const c of group) log({ series: c.series.label, id: c.prevId, action: 'resolve skipped, the first price after close has already passed, market cannot settle now' });
      return;
    }
    if (result !== 'ready') {
      for (const c of group) log({ series: c.series.label, id: c.prevId, action: 'resolve skipped, closing price not ready yet' });
      return;
    }
    await Promise.all(group.map(async (c) => {
      try {
        const tx = new Transaction().add(resolveIx(keeper.publicKey, c.prevMarket, c.series.feedAccount));
        const sig = await connection.sendTransaction(tx, [keeper]);
        sent.push({ ...c, signature: sig });
        log({ series: c.series.label, id: c.prevId, action: 'resolve sent', signature: sig });
      } catch (e) {
        log({ series: c.series.label, id: c.prevId, action: 'resolve failed', error: String(e && e.message ? e.message : e) });
      }
    }));
  }));
  let remainingSigs = sent.map((s) => s.signature);
  const failedSigs = new Set();
  const confirmDeadline = Date.now() + 15000;
  while (remainingSigs.length > 0 && Date.now() < confirmDeadline) {
    const statuses = await connection.getSignatureStatuses(remainingSigs, { searchTransactionHistory: true });
    const next = [];
    for (let i = 0; i < remainingSigs.length; i++) {
      const st = statuses?.value?.[i];
      if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') {
        if (st.err) failedSigs.add(remainingSigs[i]);
      } else if (st?.err) {
        failedSigs.add(remainingSigs[i]);
      } else {
        next.push(remainingSigs[i]);
      }
    }
    remainingSigs = next;
    if (remainingSigs.length > 0) await new Promise((r) => setTimeout(r, 1000));
  }
  const confirmedSet = new Set(sent.map((s) => s.signature).filter((sig) => !remainingSigs.includes(sig) && !failedSigs.has(sig)));
  const resolvedMarkets = [];
  for (const s of sent) {
    if (failedSigs.has(s.signature)) {
      log({ series: s.series.label, id: s.prevId, action: 'resolve failed on chain', signature: s.signature });
      continue;
    }
    if (confirmedSet.has(s.signature)) {
      log({ series: s.series.label, id: s.prevId, action: 'resolved', signature: s.signature });
      resolvedMarkets.push(s);
    } else {
      log({ series: s.series.label, id: s.prevId, action: 'resolve sent but not confirmed in time', signature: s.signature });
    }
  }
  if (resolvedMarkets.length > 0) {
    await Promise.allSettled(resolvedMarkets.map(async (s) => {
      await refreshSupabaseBets(keeper, s.prevMarket);
      await refreshSupabaseMultis(keeper, s.prevMarket);
    }));
  }
}

main().catch((e) => {
  log({ error: String(e && e.message ? e.message : e) });
  process.exit(1);
});
