// Profile totals test. Run: node test/test-profile-totals.mjs
// Drives the real api/auth.ts profile action with a stubbed
// Supabase fetch, so the counting in syncTotals is tested, not
// a copy of it. The fixture is the user's real chain truth from
// 4 Dec 2026: 5 house bets, 3 won, 1 lost, 1 cashed out, 23
// USDC staked, 21.96 USDC won, plus the 2-leg multi slip, 1
// USDC staked, won, paid 1.0201 USDC.
// The cashed out bet carries payout_usdc 0.95, which is the cash
// out amount, not a win, so USDC won must stay 22.9811, not
// 23.9311. A lost bet with payout_usdc 0 adds nothing either.
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(__dirname, '..');

process.env.SUPABASE_URL = 'https://mock.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-key';

const WALLET = '9fWYTjqMYRrHiQXcxMqGo7GhhM7jkWYQhoviGZbjXGUk';
const TOKEN = 't'.repeat(40);
const tokenHash = createHash('sha256').update(TOKEN).digest('hex');

// In-memory PostgREST tables, as the stub fetch sees them.
const betsRows = [
  { status: 'claimed', stake_usdc: 5, payout_usdc: 13.35 },
  { status: 'claimed', stake_usdc: 3, payout_usdc: 3.561 },
  { status: 'lost', stake_usdc: 5, payout_usdc: 0 },
  { status: 'claimed', stake_usdc: 5, payout_usdc: 5.05 },
  { status: 'cashed_out', stake_usdc: 5, payout_usdc: 0.95 },
];
const multiRows = [
  { status: 'claimed', stake_usdc: 1, payout_usdc: 1.0201 },
];
const userRow = {
  wallet_address: WALLET,
  first_seen: '2026-12-04T19:00:00.000Z',
  last_seen: '2026-12-04T22:00:00.000Z',
  total_bets: 0,
  total_volume_usdc: 0,
  total_wins: 0,
  total_losses: 0,
  total_cashed_out: 0,
  referral_code: 'ABCDEFGH',
  referred_by: null,
};
const sessionRow = {
  token_hash: tokenHash,
  wallet_address: WALLET,
  expires_at: new Date(Date.now() + 86400000).toISOString(),
  revoked_at: null,
};

function tableRows(url) {
  const offset = Number(new URL(url).searchParams.get('offset') ?? '0');
  if (url.includes('/rest/v1/bets?')) return offset === 0 ? betsRows : [];
  if (url.includes('/rest/v1/multi_bets?')) return offset === 0 ? multiRows : [];
  if (url.includes('/rest/v1/users?')) return [userRow];
  if (url.includes('/rest/v1/sessions?')) return [sessionRow];
  return [];
}

globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method ?? 'GET';
  const text = JSON.stringify(method === 'GET' ? tableRows(String(url)) : []);
  return { ok: true, status: 200, text: async () => text };
};

// Bundle the real server file, then import it.
const bundle = path.join(__dirname, '.tmp-profile-auth.mjs');
execSync(
  `${path.join(repo, 'frontend', 'node_modules', '.bin', 'esbuild')} ${path.join(repo, 'api', 'auth.ts')} --bundle --platform=node --format=esm --outfile=${bundle}`,
  { stdio: 'pipe' },
);
const { default: handler } = await import(bundle);

function mockRes() {
  const res = { statusCode: 0, body: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

const req = {
  method: 'POST',
  body: { action: 'profile', wallet: WALLET, token: TOKEN },
};
const res = mockRes();
await handler(req, res);

let passed = 0;
let failed = 0;
function eq(name, actual, expected) {
  const ok = typeof expected === 'number'
    ? Math.abs(actual - expected) < 0.000001
    : actual === expected;
  if (ok) {
    passed += 1;
    console.log(`ok: ${name} = ${actual}`);
  } else {
    failed += 1;
    console.log(`FAIL: ${name} expected ${expected}, got ${actual}`);
  }
}

eq('status', res.statusCode, 200);
const profile = res.body?.profile ?? {};
eq('total_bets', profile.total_bets, 6);
eq('total_wins', profile.total_wins, 4);
eq('total_losses', profile.total_losses, 1);
eq('total_cashed_out', profile.total_cashed_out, 1);
eq('total_volume_usdc', profile.total_volume_usdc, 24);
eq('total_won_usdc', profile.total_won_usdc, 22.9811);
eq('referral_code', profile.referral_code, 'ABCDEFGH');
eq('wallet_address', profile.wallet_address, WALLET);

fs.unlinkSync(bundle);
console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
