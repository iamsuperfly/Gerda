// Gerda end-to-end test, devnet only, no real money.
// Modes: --status (read only), --bet, --resolve, --claim, --full (bet, wait for close, resolve, claim).
// Run from ~/workspace/solana-prediction-market/test with node_modules from ../keeper.
// Bettor keypair: ../hidden_files/bettor-wallet.json, mode 600, never pushed, never logged.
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
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddress,
  createAssociatedTokenAccountIdempotentInstruction,
} from '@solana/spl-token';

const RPC_URL = 'https://api.devnet.solana.com';
const PROGRAM_ID = new PublicKey('13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv');
const USDC_MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const PYTH_FEED_ACCOUNT = new PublicKey('7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
const PYTH_FEED_ID_HEX = 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';
const MARKET = new PublicKey('EFxGdiyYpGDe3WWvKaAHSNhqqYJiqCroCTxBp3kXv8ox');
const SIDE_YES = 1;
const SIDE_NO = 2;
const BET_SIDE = process.env.BET_SIDE === 'yes' ? SIDE_YES : SIDE_NO; // default No, set BET_SIDE=yes for a Yes bet
const BET_SIDE_NAME = BET_SIDE === SIDE_YES ? 'Yes' : 'No';
const BET_USDC = 5_000_000n; // 5 USDC, 6 decimals

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BETTOR_PATH = path.join(__dirname, '..', 'hidden_files', 'bettor-wallet.json');

function log(obj) { console.log(JSON.stringify(obj)); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function vaultPda(market) {
  return PublicKey.findProgramAddressSync([Buffer.from('vault'), market.toBuffer()], PROGRAM_ID);
}
function positionPda(market, bettor) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('position'), market.toBuffer(), bettor.toBuffer()], PROGRAM_ID);
}
function ixData(discriminant, ...parts) {
  const disc = new Uint8Array(1); disc[0] = discriminant;
  const out = new Uint8Array(1 + parts.reduce((n, p) => n + p.length, 0));
  out.set(disc, 0); let off = 1;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return Buffer.from(out);
}
function u64(v) { const o = new Uint8Array(8); new DataView(o.buffer).setBigUint64(0, BigInt(v), true); return o; }

function decodeMarket(data) {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const q = Buffer.from(data.slice(40, 200)); const end = q.indexOf(0);
  return {
    question: q.slice(0, end === -1 ? 160 : end).toString(),
    thresholdMicroUsd: d.getBigUint64(200, true).toString(),
    closeTs: Number(d.getBigInt64(240, true)),
    totalYes: d.getBigUint64(264, true).toString(),
    totalNo: d.getBigUint64(272, true).toString(),
    totalClaimed: d.getBigUint64(280, true).toString(),
    status: data[288], winningSide: data[289],
    resolvedPriceMicroUsd: d.getBigInt64(290, true).toString(),
    resolvedAt: Number(d.getBigInt64(298, true)),
  };
}
function decodePosition(data) {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    side: data[72], claimed: data[73] !== 0,
    amountYes: d.getBigUint64(74, true).toString(),
    amountNo: d.getBigUint64(82, true).toString(),
  };
}
function parsePyth(data) {
  const buf = Buffer.from(data);
  if (buf.length < 134) return null;
  if (buf.subarray(0, 8).toString('hex') !== '22f123639d7ef4cd') return null;
  if (buf[40] !== 1) return null;
  const off = 41;
  if (buf.subarray(off, off + 32).toString('hex') !== PYTH_FEED_ID_HEX) return null;
  const price = buf.readBigInt64LE(off + 32);
  const conf = buf.readBigUInt64LE(off + 40);
  const exponent = buf.readInt32LE(off + 48);
  const publishTime = Number(buf.readBigInt64LE(off + 52));
  return { priceUsd: Number(price) * 10 ** exponent, confUsd: Number(conf) * 10 ** exponent, publishTime };
}

async function sendAndConfirm(connection, tx, signers, label) {
  tx.recentBlockhash = (await connection.getLatestBlockhash('confirmed')).blockhash;
  tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  log({ step: label, signature: sig, explorer: `https://explorer.solana.com/tx/${sig}?cluster=devnet` });
  // Poll over HTTPS, websocket confirmation fails in this VM.
  for (let i = 0; i < 60; i++) {
    const st = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
    const v = st && st.value;
    if (v && v.confirmationStatus === 'confirmed' || v && v.confirmationStatus === 'finalized') {
      if (v.err) throw new Error(`${label} failed on chain: ${JSON.stringify(v.err)}`);
      log({ step: label, confirmed: v.confirmationStatus, slot: v.slot });
      return sig;
    }
    if (v && v.err) throw new Error(`${label} failed on chain: ${JSON.stringify(v.err)}`);
    await sleep(2000);
  }
  throw new Error(`${label} not confirmed after 120s, signature ${sig}`);
}

async function getUsdcBalance(connection, owner) {
  const ata = await getAssociatedTokenAddress(USDC_MINT, owner);
  const info = await connection.getTokenAccountBalance(ata).catch(() => null);
  return { ata: ata.toBase58(), amount: info ? info.value.amount : '0', uiAmount: info ? info.value.uiAmount : 0 };
}

async function status(connection, bettor) {
  const mInfo = await connection.getAccountInfo(MARKET);
  const market = mInfo ? decodeMarket(mInfo.data) : null;
  const [vault] = vaultPda(MARKET);
  const vBal = await getUsdcBalance(connection, vault).catch(() => null);
  const vaultInfo = await connection.getAccountInfo(vault);
  const vaultRaw = vaultInfo ? await connection.getTokenAccountBalance(vault).catch(() => null) : null;
  const [pos] = positionPda(MARKET, bettor.publicKey);
  const pInfo = await connection.getAccountInfo(pos);
  const feedInfo = await connection.getAccountInfo(PYTH_FEED_ACCOUNT);
  const live = feedInfo ? parsePyth(feedInfo.data) : null;
  const solBal = await connection.getBalance(bettor.publicKey);
  const usdc = await getUsdcBalance(connection, bettor.publicKey);
  log({
    step: 'status', nowUnix: Math.floor(Date.now() / 1000), nowUtc: new Date().toISOString(),
    market, marketExists: !!mInfo, vault: vault.toBase58(),
    vaultUsdc: vaultRaw ? vaultRaw.value.uiAmount : 0,
    position: pInfo ? decodePosition(pInfo.data) : null, positionExists: !!pInfo,
    livePyth: live, bettorSol: solBal / 1e9, bettorUsdc: usdc,
  });
  return { market, live };
}

async function bet(connection, bettor) {
  const usdc = await getUsdcBalance(connection, bettor.publicKey);
  log({ step: 'bet-pre', bettorUsdc: usdc });
  if (BigInt(usdc.amount) < BET_USDC) {
    throw new Error(`bettor has ${usdc.uiAmount} USDC, need 5 USDC from the Circle faucet first`);
  }
  const [vault] = vaultPda(MARKET);
  const [pos] = positionPda(MARKET, bettor.publicKey);
  const ata = await getAssociatedTokenAddress(USDC_MINT, bettor.publicKey);
  const ataInfo = await connection.getAccountInfo(ata);
  const tx = new Transaction();
  if (!ataInfo) tx.add(createAssociatedTokenAccountIdempotentInstruction(bettor.publicKey, ata, bettor.publicKey, USDC_MINT));
  tx.add(new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: bettor.publicKey, isSigner: true, isWritable: true },
      { pubkey: MARKET, isSigner: false, isWritable: true },
      { pubkey: pos, isSigner: false, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: ixData(1, new Uint8Array([BET_SIDE]), u64(BET_USDC)),
  }));
  const sig = await sendAndConfirm(connection, tx, [bettor], `PlaceBet-5-USDC-${BET_SIDE_NAME}`);
  await status(connection, bettor);
  return sig;
}

async function resolve(connection, bettor) {
  // The program only accepts a Pyth price published inside [close, close + 600s].
  // The push feed updates about every 30s, so the price right after close is
  // usually still from before close and Resolve fails with OraclePriceTooOld (8).
  // Wait for a fresh price before sending, retry for up to 10 minutes.
  for (let i = 0; i < 120; i++) {
    const feedInfo = await connection.getAccountInfo(PYTH_FEED_ACCOUNT);
    const live = feedInfo ? parsePyth(feedInfo.data) : null;
    const mInfo = await connection.getAccountInfo(MARKET);
    const market = mInfo ? decodeMarket(mInfo.data) : null;
    if (market && market.status === 1) { log({ step: 'Resolve-already-resolved', market }); return null; }
    if (live && market && live.publishTime >= market.closeTs) break;
    log({ step: 'resolve-wait-fresh-price', attempt: i, livePublishTime: live ? live.publishTime : null, closeTs: market ? market.closeTs : null });
    await sleep(5000);
  }
  const tx = new Transaction().add(new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: bettor.publicKey, isSigner: true, isWritable: true },
      { pubkey: MARKET, isSigner: false, isWritable: true },
      { pubkey: PYTH_FEED_ACCOUNT, isSigner: false, isWritable: false },
    ],
    data: ixData(2),
  }));
  const sig = await sendAndConfirm(connection, tx, [bettor], 'Resolve');
  await status(connection, bettor);
  return sig;
}

async function claim(connection, bettor) {
  const before = await getUsdcBalance(connection, bettor.publicKey);
  const [vault] = vaultPda(MARKET);
  const [pos] = positionPda(MARKET, bettor.publicKey);
  const ata = await getAssociatedTokenAddress(USDC_MINT, bettor.publicKey);
  const tx = new Transaction().add(new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: bettor.publicKey, isSigner: true, isWritable: true },
      { pubkey: MARKET, isSigner: false, isWritable: true },
      { pubkey: pos, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: ixData(4),
  }));
  log({ step: 'claim-pre', bettorUsdcBefore: before });
  const sig = await sendAndConfirm(connection, tx, [bettor], 'Claim');
  const after = await getUsdcBalance(connection, bettor.publicKey);
  log({ step: 'claim-post', bettorUsdcAfter: after });
  await status(connection, bettor);
  return sig;
}

async function main() {
  const mode = process.argv[2] || '--status';
  const connection = new Connection(RPC_URL, 'confirmed');
  const secret = JSON.parse(fs.readFileSync(BETTOR_PATH, 'utf8'));
  const bettor = Keypair.fromSecretKey(Uint8Array.from(secret));
  log({ bettor: bettor.publicKey.toBase58(), market: MARKET.toBase58(), mode });
  if (mode === '--status') { await status(connection, bettor); return; }
  if (mode === '--bet') { await bet(connection, bettor); return; }
  if (mode === '--resolve') { await resolve(connection, bettor); return; }
  if (mode === '--claim') { await claim(connection, bettor); return; }
  if (mode === '--full') {
    await bet(connection, bettor);
    let st = await status(connection, bettor);
    while (Math.floor(Date.now() / 1000) < st.market.closeTs + 5) {
      const left = st.market.closeTs + 5 - Math.floor(Date.now() / 1000);
      log({ step: 'wait-for-close', secondsLeft: left });
      await sleep(Math.min(30000, left * 1000));
      st = await status(connection, bettor);
    }
    await resolve(connection, bettor);
    await claim(connection, bettor);
    log({ step: 'full-e2e-done' });
    return;
  }
  throw new Error(`unknown mode ${mode}`);
}

main().catch((e) => { log({ error: e.message }); process.exit(1); });
