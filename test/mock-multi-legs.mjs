// Mock test for the multi share legs fix. Run: node test/mock-multi-legs.mjs
// Simulates PostgREST exactly as the bug presented it: a POST
// upsert with Prefer resolution=merge-duplicates and no
// return=representation returns no row (empty body). The fixed
// code asks for return=representation and, if it still gets no
// row, re-reads the slip by multi_address before inserting legs.
// Also simulates Helius chain reads for one known slip shape.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(__dirname, 'supabase-record.mjs'));
const { Keypair, PublicKey } = require(path.join(__dirname, '..', 'keeper', 'node_modules', '@solana/web3.js'));

process.env.SUPABASE_URL = 'https://mock.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-key';
process.env.HELIUS_API_KEY = 'mock-helius-key';

const wallet = Keypair.generate();
const WALLET = wallet.publicKey.toBase58();
const MULTI = Keypair.generate().publicKey.toBase58();
const MARKET1 = Keypair.generate().publicKey;
const MARKET2 = Keypair.generate().publicKey;
const TOKEN = 'a'.repeat(40);
const tokenHash = createHash('sha256').update(TOKEN).digest('hex');

// In-memory PostgREST tables.
const db = { multi_bets: [], multi_legs: [], users: [], sessions: [{ token_hash: tokenHash, wallet_address: WALLET, expires_at: new Date(Date.now() + 86400000).toISOString(), revoked_at: null }] };
let nextId = 1;
const uuid = () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;

function marketBytes(marketId, thresholdMicro, closeTs) {
  const b = Buffer.alloc(343);
  b.writeBigUInt64LE(BigInt(thresholdMicro), 200);
  b.writeBigInt64LE(BigInt(closeTs), 240);
  b[288] = 1; // resolved
  b[289] = 2; // No won
  b.writeBigInt64LE(BigInt(60481646), 290);
  b.writeBigUInt64LE(BigInt(marketId), 308);
  b[316] = 1; // house mode
  return b;
}
function multiBytes() {
  const b = Buffer.alloc(290);
  wallet.publicKey.toBuffer().copy(b, 8);
  b.writeBigUInt64LE(BigInt(1000000), 40); // 1 USDC stake
  b.writeUInt32LE(1020, 48);
  b.writeBigUInt64LE(BigInt(1020100), 52);
  b[60] = 2;
  b[61] = 0; // open
  MARKET1.toBuffer().copy(b, 62);
  b[62 + 32] = 2;
  b.writeUInt32LE(1010, 62 + 33);
  MARKET2.toBuffer().copy(b, 62 + 38);
  b[62 + 38 + 32] = 2;
  b.writeUInt32LE(1010, 62 + 38 + 33);
  return b;
}

function parseQuery(url) {
  const u = new URL(url);
  const q = {};
  for (const [k, v] of u.searchParams) q[k] = v;
  return { path: u.pathname.replace('/rest/v1/', ''), q };
}

globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method || 'GET';
  const headers = opts.headers || {};
  if (typeof url === 'string' && url.includes('helius-rpc.com')) {
    const body = JSON.parse(opts.body);
    if (body.method === 'getAccountInfo') {
      const addr = body.params[0];
      let data = null;
      if (addr === MULTI) data = multiBytes().toString('base64');
      else if (addr === MARKET1.toBase58()) data = marketBytes(5998011, 61290000, 1796421600).toString('base64');
      else if (addr === MARKET2.toBase58()) data = marketBytes(6499005, 62320000, 1796421600).toString('base64');
      return { json: async () => ({ result: { value: data ? { data: [data, 'base64'] } : null } }) };
    }
    if (body.method === 'getTransaction') {
      return { json: async () => ({ result: { meta: { err: null }, transaction: { message: { accountKeys: [WALLET, MULTI] } } } }) };
    }
    return { json: async () => ({ result: null }) };
  }
  // Supabase REST mock.
  const { path, q } = parseQuery(url);
  const body = opts.body ? JSON.parse(opts.body) : undefined;
  const prefer = headers.Prefer || '';
  const returnsRow = prefer.includes('return=representation');
  const text = (status, payload) => ({ ok: status >= 200 && status < 300, status, text: async () => (payload === null ? '' : JSON.stringify(payload)) });
  if (path === 'sessions' && method === 'GET') {
    const row = db.sessions.find((s) => s.token_hash === q['token_hash']?.replace('eq.', '') && s.wallet_address === q['wallet_address']?.replace('eq.', ''));
    return text(200, row ? [row] : []);
  }
  if (path === 'sessions' && method === 'PATCH') return text(200, returnsRow ? [] : null);
  if (path === 'users' && method === 'POST') return text(201, returnsRow ? [{ wallet_address: WALLET }] : null);
  if (path.startsWith('multi_bets') && method === 'POST') {
    const existing = db.multi_bets.find((r) => r.wallet_address === body.wallet_address && r.multi_address === body.multi_address);
    const row = existing || { ...body, id: uuid(), created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    if (!existing) db.multi_bets.push(row);
    else Object.assign(row, body);
    return text(201, returnsRow ? [row] : null);
  }
  if (path.startsWith('multi_bets') && method === 'GET') {
    const rows = db.multi_bets.filter((r) => (!q.multi_address || r.multi_address === q.multi_address.replace('eq.', '')) && (!q.wallet_address || r.wallet_address === q.wallet_address.replace('eq.', '')));
    return text(200, rows);
  }
  if (path.startsWith('multi_bets') && method === 'PATCH') {
    const id = q.id?.replace('eq.', '');
    const row = db.multi_bets.find((r) => r.id === id);
    if (row) Object.assign(row, body);
    return text(200, returnsRow ? (row ? [row] : []) : null);
  }
  if (path.startsWith('multi_legs') && method === 'POST') {
    const existing = db.multi_legs.find((r) => r.multi_bet_id === body.multi_bet_id && r.leg_index === body.leg_index);
    if (existing) Object.assign(existing, body);
    else db.multi_legs.push({ ...body, id: uuid() });
    const row = db.multi_legs.find((r) => r.multi_bet_id === body.multi_bet_id && r.leg_index === body.leg_index);
    return text(201, returnsRow ? [row] : null);
  }
  if (path.startsWith('multi_legs') && method === 'GET') {
    const rows = db.multi_legs.filter((r) => r.multi_bet_id === q['multi_bet_id']?.replace('eq.', '')).sort((a, b) => a.leg_index - b.leg_index);
    return text(200, rows);
  }
  if (path.startsWith('multi_legs') && method === 'PATCH') {
    const id = q.id?.replace('eq.', '');
    const row = db.multi_legs.find((r) => r.id === id);
    if (row) Object.assign(row, body);
    return text(200, returnsRow ? (row ? [row] : []) : null);
  }
  return text(404, { code: '404', message: 'mock route not found: ' + path });
};

const { default: handler } = await import(path.join(__dirname, '..', 'api', 'multi.ts'));

function res() {
  const r = { statusCode: 0, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(s) { this.statusCode = s; return this; }, json(b) { this.body = b; } };
  return r;
}
const legs = [
  { market_address: MARKET1.toBase58(), market_id: 5998011, series: '30m', side: 2, locked_odds_milli: 1010, threshold_usd: 61.29, close_ts: 1796421600 },
  { market_address: MARKET2.toBase58(), market_id: 6499005, series: '1h', side: 2, locked_odds_milli: 1010, threshold_usd: 62.32, close_ts: 1796421600 },
];
const bet = { multi_address: MULTI, multi_id: 1796421442062, stake_usdc: 1, combined_odds_milli: 1020, capped_payout_usdc: 1.0201, legs };
const auth = { wallet: WALLET, token: TOKEN };

let failures = 0;
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!cond) failures += 1;
}
function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });
}

// 1. Record a fresh slip. The mock upsert returns no row when
// Prefer lacks return=representation, so the old code would
// have sent multi_bet_id null and failed. The fix asks for the
// row and re-reads it, so legs must save.
let r = res();
await handler({ method: 'POST', body: { action: 'record', ...auth, bet, tx_signature: 'tx1' } }, r);
check('record returns 200', r.statusCode === 200, r.body);
check('record slip has id', Boolean(r.body?.multi?.id));
check('record slip has 2 legs', r.body?.multi?.legs?.length === 2, r.body?.multi?.legs?.length);
check('legs carry the slip id', r.body?.multi?.legs?.every((l) => l.multi_bet_id === r.body.multi.id));

// 2. Simulate the pre-fix state: wipe legs, then refresh. The
// refresh must backfill legs from the chain with won results.
db.multi_legs.length = 0;
r = res();
await handler({ method: 'POST', body: { action: 'refresh', ...auth, multi_address: MULTI } }, r);
check('refresh returns 200', r.statusCode === 200, r.body);
check('refresh status won', r.body?.status === 'won', r.body?.status);
r = res();
await handler({ method: 'POST', body: { action: 'list', ...auth } }, r);
check('list shows 2 legs after refresh backfill', r.body?.multis?.[0]?.legs?.length === 2, r.body?.multis?.[0]?.legs?.length);
check('backfilled legs won', r.body?.multis?.[0]?.legs?.every((l) => l.result === 'won'));
eq('backfilled leg market ids', r.body?.multis?.[0]?.legs?.map((l) => l.market_id), [5998011, 6499005]);
eq('backfilled leg series', r.body?.multis?.[0]?.legs?.map((l) => l.series), ['30m', '1h']);

// 3. Simulate the pre-fix state again, then re-record the same
// slip. The existing-slip branch must backfill legs too.
db.multi_legs.length = 0;
r = res();
await handler({ method: 'POST', body: { action: 'record', ...auth, bet, tx_signature: 'tx1' } }, r);
check('re-record returns 200', r.statusCode === 200, r.body);
check('re-record backfills 2 legs', r.body?.multi?.legs?.length === 2, r.body?.multi?.legs?.length);

// 4. Idempotent: recording a third time must not duplicate legs.
r = res();
await handler({ method: 'POST', body: { action: 'record', ...auth, bet, tx_signature: 'tx1' } }, r);
check('no duplicate legs on third record', db.multi_legs.length === 2, db.multi_legs.length);

// 5. A slip whose legs were backfilled with an empty series,
// as the first live fix did before the series mapping was
// fixed, must get the series corrected by a refresh, and the
// won results must stay won.
db.multi_legs.forEach((l) => { l.series = ''; });
r = res();
await handler({ method: 'POST', body: { action: 'refresh', ...auth, multi_address: MULTI } }, r);
check('refresh with empty series returns 200', r.statusCode === 200, r.body);
r = res();
await handler({ method: 'POST', body: { action: 'list', ...auth } }, r);
eq('refresh corrects empty series', r.body?.multis?.[0]?.legs?.map((l) => l.series), ['30m', '1h']);
check('refresh keeps won results', r.body?.multis?.[0]?.legs?.every((l) => l.result === 'won'));

// 6. Re-recording the same slip must also correct a wrong
// series, without resetting a won leg back to pending.
db.multi_legs.forEach((l) => { l.series = ''; });
r = res();
await handler({ method: 'POST', body: { action: 'record', ...auth, bet, tx_signature: 'tx1' } }, r);
check('re-record returns 200', r.statusCode === 200, r.body);
eq('re-record corrects empty series', r.body?.multi?.legs?.map((l) => l.series), ['30m', '1h']);
check('re-record keeps won results', r.body?.multi?.legs?.every((l) => l.result === 'won'));

console.log(failures === 0 ? 'ALL MOCK TESTS PASSED' : `${failures} MOCK TESTS FAILED`);
process.exit(failures === 0 ? 0 : 1);
