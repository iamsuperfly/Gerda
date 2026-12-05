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
//   30m: base 1000000, 1h: base 2000000, 4h: base 3000000, 1d: base 4000000
//   House mode, mode 1: 30m base 5000000, 1h base 6000000,
//   4h base 7000000, 1d base 8000000. House series are off until
//   HOUSE_ENABLED flips after the v2 program redeploy.
//   id = base + floor(now / duration)
//   close = (epoch + 1) * duration
//   question = Will SOL close above $X in 30m / 1h / 4h / 1d?
//   threshold X = live SOL price at creation, to two decimals.
//
// Run: npm run dry (no transactions) or npm start (one pass, then exit).
// Schedule it every 5 minutes. Each market costs rent for the market
// account plus the vault token account, about 0.005 SOL per market,
// paid from the deploy wallet. That is the recurring cost to watch.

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
// ETH/USD sponsored push-feed account, shard 0, verified live on
// devnet 5 Dec 2026, Step 0, see RUN_LOG.md.
const PYTH_ETH_FEED_ACCOUNT = new PublicKey('42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC');
const PYTH_ETH_FEED_ID_HEX = 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace';
// BTC/USD sponsored push-feed account, shard 0, verified live on
// devnet 5 Dec 2026, Step 0, see RUN_LOG.md: BTC $43746.95, 47 seconds old.
const PYTH_BTC_FEED_ACCOUNT = new PublicKey('4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo');
const PYTH_BTC_FEED_ID_HEX = 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43';
const SETTLE_WINDOW_SECS = 600;
const SITE_URL = process.env.GERDA_SITE_URL || 'https://gerda-gold.vercel.app';

// ETH series, 5 Dec 2026, step 6, ETH first. ETH parimutuel
// bases 11000000 to 14000000, ETH house bases 15000000 to
// 18000000, same ranges as the program, feed_id_for_market_id
// in state.rs. BTC series, 5 Dec 2026, step 6, BTC after ETH:
// BTC parimutuel bases 21000000 to 24000000, BTC house bases
// 25000000 to 28000000. One shared pool for all three assets.
// Rounding is 2 decimals for ETH, same as SOL, whole dollars
// for BTC.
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

// House mode series, mode 1. Same durations, separate base ids so a
// market is never mixed mode mid flight, and old parimutuel markets
// settle parimutuel.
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

// Do not create house markets before the program redeploy. The old
// program would settle them parimutuel and the house odds display
// would be a lie. Flip to true only after the v2 program is live.
const HOUSE_ENABLED = true;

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

function createMarketIx(creator, id, question, thresholdMicroUsd, closeTs, mode = 0) {
  const [market] = marketPda(creator, id);
  const [vault] = vaultPda(market);
  // v2 program on chain requires the trailing mode byte for both
  // modes, 0 parimutuel, 1 house. Omitting it fails with invalid
  // instruction data. The v1 no mode byte form was only for the old
  // program, which was replaced by the v2 redeploy on 4 Dec 2026.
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
  return { priceUsd: Number(price) * 10 ** exponent, publishTime };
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

async function waitForFreshPythPrice(connection, closeTs, feedAccount = PYTH_FEED_ACCOUNT, feedIdHex = PYTH_FEED_ID_HEX) {
  // The program only accepts a Pyth price published inside
  // [close, close + 600s]. The push feed updates about every 30s, so
  // the price right after close is usually still from before close
  // and Resolve fails with OraclePriceTooOld. Wait for a fresh price
  // before sending, retry for up to 10 minutes.
  for (let i = 0; i < 120; i++) {
    const feedInfo = await connection.getAccountInfo(feedAccount);
    const live = feedInfo ? parsePythPrice(feedInfo.data, feedIdHex) : null;
    if (live && live.publishTime >= closeTs) return true;
    await new Promise((r) => setTimeout(r, 5000));
  }
  return false;
}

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

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const now = Math.floor(Date.now() / 1000);
  const connection = new Connection(RPC_URL, 'confirmed');
  const secret = JSON.parse(fs.readFileSync(KEYPAIR_PATH, 'utf8'));
  const keeper = Keypair.fromSecretKey(Uint8Array.from(secret));
  const balance = await connection.getBalance(keeper.publicKey);
  log({ keeper: keeper.publicKey.toBase58(), balanceLamports: balance, balanceSol: balance / 1e9, dryRun, now });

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
  // House markets stay off until HOUSE_ENABLED flips after the v2
  // program redeploy. Until then only the parimutuel series run.
  const activeSeries = HOUSE_ENABLED ? [...SERIES, ...HOUSE_SERIES] : SERIES;
  log({ houseEnabled: HOUSE_ENABLED, series: activeSeries.map((s) => `${s.label}:${s.baseId}:mode${s.mode}:${s.asset}`) });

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
        createMarketIx(keeper.publicKey, id, question, BigInt(Math.round(thresholdUsd * 1000000)), closeTs, series.mode),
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
    const fresh = await waitForFreshPythPrice(connection, Number(prev.closeTs), series.feedAccount, series.feedIdHex);
    if (!fresh) {
      log({ series: series.label, id: prevId, action: 'resolve skipped, closing price not ready yet' });
      continue;
    }
    try {
      const tx = new Transaction().add(resolveIx(keeper.publicKey, prevMarket, series.feedAccount));
      const sig = await sendAndConfirmHttps(connection, tx, [keeper], 'Resolve');
      log({ series: series.label, id: prevId, action: 'resolved', signature: sig });
      await refreshSupabaseBets(keeper, prevMarket);
      await refreshSupabaseMultis(keeper, prevMarket);
    } catch (e) {
      log({ series: series.label, id: prevId, action: 'resolve failed', error: String(e && e.message ? e.message : e) });
    }
  }
}

main().catch((e) => {
  log({ error: String(e && e.message ? e.message : e) });
  process.exit(1);
});
