// Share codes, through /api/share.
// The browser never talks to Supabase directly and never sees a
// Supabase key. Creating a code needs a signed wallet message,
// the same sign in as My bets. Opening a shared link needs no
// sign in at all, anyone with the code can see the bet, because
// a shared bet holds nothing private: market, side, stake, odds
// and threshold are all public on chain anyway.
//
// A share code is for copying one bet, nothing else. There is no
// referral recording here: referred_by is a per-user code given
// at sign-up, in the user registration step, and there is no
// incentive on either code for now.
//
// On localhost there is no Vercel function, so these calls return
// null and the page carries on without share codes.
import type { BetAuth, BetInput } from './mybets';

export interface ShareRow {
  code: string;
  wallet_address: string;
  market_address: string;
  market_id: number;
  side: number;
  stake_usdc: number;
  locked_odds_milli: number | null;
  threshold_usd: number;
  close_ts: number;
  expires_at: string;
  copied_count: number;
  link: string;
  expired?: boolean;
  market_status?: number | null;
  winning_side?: number | null;
  resolved_price_usd?: number | null;
}

async function callShare(body: Record<string, unknown>): Promise<any | null> {
  if (typeof window === 'undefined') return null;
  try {
    const res = await fetch(`${window.location.origin}/api/share`, {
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

export async function createShare(
  auth: BetAuth,
  bet: BetInput,
  txSignature?: string,
  positionAddress?: string,
): Promise<ShareRow | null> {
  const data = await callShare({
    action: 'create',
    ...auth,
    bet,
    tx_signature: txSignature ?? null,
    position_address: positionAddress ?? null,
  });
  if (!data || !data.share) return null;
  return data.share as ShareRow;
}

export async function resolveShare(code: string): Promise<ShareRow | null> {
  const data = await callShare({ action: 'resolve', code });
  if (!data || !data.share) return null;
  return data.share as ShareRow;
}

export async function copyShare(code: string): Promise<number | null> {
  const data = await callShare({ action: 'copy', code });
  if (!data || typeof data.copied_count !== 'number') return null;
  return data.copied_count;
}

export async function listMyShares(auth: BetAuth): Promise<ShareRow[] | null> {
  const data = await callShare({ action: 'list', ...auth });
  if (!data || !Array.isArray(data.shares)) return null;
  return data.shares as ShareRow[];
}
