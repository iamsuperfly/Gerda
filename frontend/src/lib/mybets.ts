// My bets, from Supabase through /api/bets.
// The browser never talks to Supabase directly and never sees a
// Supabase key. It signs a short message with its wallet, sends
// the signature to /api/bets, and the server returns only that
// wallet's bets, all of them, newest first, no row limit. The
// server pages through Supabase 1000 rows at a time in the
// background, so a wallet with more than 1000 bets still gets
// every bet back.
//
// On localhost there is no Vercel function, so these calls return
// null and the page falls back to reading the last markets from
// the chain, the same stopgap it used before Supabase.
import type { PublicKey } from '@solana/web3.js';

export interface BetRow {
  id: string;
  wallet_address: string;
  market_address: string;
  market_id: number;
  series: string;
  mode: number;
  side: number;
  stake_usdc: number;
  locked_odds_milli: number | null;
  threshold_usd: number;
  close_ts: number;
  status: string;
  payout_usdc: number | null;
  claimed: boolean;
  created_at: string;
  updated_at: string;
}

export interface BetAuth {
  wallet: string;
  message: string;
  signature: string;
}

// A long session token, issued at sign-in, valid 30 days, kept
// in localStorage. After sign-in the browser sends this, not a
// fresh signature, so there is no 9 minute re-sign and no per
// tab re-sign. The server checks the token, or a fresh signature
// for callers that have no token yet, like the keeper.
export interface TokenAuth {
  wallet: string;
  token: string;
}

export type ServerAuth = BetAuth | TokenAuth;

export function authMessage(wallet: string, timeSecs: number): string {
  return `Gerda sign in\nWallet: ${wallet}\nTime: ${timeSecs}`;
}

function base64Encode(bytes: Uint8Array): string {
  let out = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

// Sign the sign in message with the connected wallet. Returns
// null when the wallet cannot sign, so the caller can fall back
// to the chain instead of failing the page.
export async function signAuth(
  wallet: PublicKey,
  signMessage: ((message: Uint8Array) => Promise<Uint8Array>) | undefined,
): Promise<BetAuth | null> {
  if (!signMessage) return null;
  try {
    const timeSecs = Math.floor(Date.now() / 1000);
    const message = authMessage(wallet.toBase58(), timeSecs);
    const signed = await signMessage(new TextEncoder().encode(message));
    return { wallet: wallet.toBase58(), message, signature: base64Encode(signed) };
  } catch {
    return null;
  }
}

async function callBets(body: Record<string, unknown>): Promise<any | null> {
  if (typeof window === 'undefined') return null;
  try {
    const res = await fetch(`${window.location.origin}/api/bets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function fetchMyBets(auth: ServerAuth): Promise<BetRow[] | null> {
  const data = await callBets({ action: 'list', ...auth });
  if (!data || !Array.isArray(data.bets)) return null;
  return data.bets as BetRow[];
}

export interface BetInput {
  market_address: string;
  market_id: number;
  series: string;
  mode: number;
  side: number;
  stake_usdc: number;
  locked_odds_milli: number | null;
  threshold_usd: number;
  close_ts: number;
}

export async function recordBet(
  auth: ServerAuth,
  bet: BetInput,
  txSignature?: string,
  positionAddress?: string,
): Promise<BetRow | null> {
  const data = await callBets({
    action: 'record',
    ...auth,
    bet,
    tx_signature: txSignature ?? null,
    position_address: positionAddress ?? null,
  });
  if (!data || !data.bet) return null;
  return data.bet as BetRow;
}

export async function refreshMarket(
  auth: ServerAuth,
  marketAddress: string,
  positionAddress?: string,
): Promise<boolean> {
  const data = await callBets({
    action: 'refresh',
    ...auth,
    market_address: marketAddress,
    position_address: positionAddress ?? null,
  });
  return data !== null;
}
