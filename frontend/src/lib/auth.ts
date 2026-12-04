// User registration, through /api/auth.
// Registration is not just connecting a wallet. Connecting is
// temporary, registering is signing a short message, "Sign in to
// Gerda", which proves the wallet is yours. No password, no email,
// no gas, no KYC.
//
// The signed message is the session proof. The server only accepts
// it for 10 minutes, so the frontend signs a fresh one when it
// expires, the same sign in as My bets and share codes. Signing
// out clears the stored signature, the wallet stays registered,
// it is not deleted.
//
// A referral code is one per-user code given at sign-up, distinct
// from the per-bet share codes. A new user can sign up with one,
// it is recorded once, at first sign-up, and never changed after.
// There is no incentive on it, and no referral payout anywhere.
//
// On localhost there is no Vercel function, so these calls return
// null and the page carries on without registration.
import type { BetAuth } from './mybets';

export interface Profile {
  wallet_address: string;
  first_seen: string;
  last_seen: string;
  total_bets: number;
  total_volume_usdc: number;
  total_wins: number;
  total_losses: number;
  referral_code: string | null;
  referred_by: string | null;
}

export interface Session {
  wallet: string;
  signed_at: number;
  expires_at: number;
}

export interface SignedIn {
  profile: Profile;
  session: Session;
  auth: BetAuth;
}

const SESSION_KEY = 'gerda.session.v1';

async function callAuth(body: Record<string, unknown>): Promise<any | null> {
  if (typeof window === 'undefined') return null;
  try {
    const res = await fetch(`${window.location.origin}/api/auth`, {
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

// Sign in, or sign up on first sign-in. The referral code is
// optional, and only counts on a first sign-up. A bad code fails
// the sign-up, so a mistyped code is never silently dropped.
export async function signIn(auth: BetAuth, referralCode?: string): Promise<SignedIn | null> {
  const code = typeof referralCode === 'string' && referralCode.trim() ? referralCode.trim() : undefined;
  const data = await callAuth({
    action: 'register',
    ...auth,
    referral_code: code ?? null,
  });
  if (!data || !data.profile || !data.session) return null;
  const signedIn: SignedIn = { profile: data.profile as Profile, session: data.session as Session, auth };
  try {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(signedIn));
  } catch {
    // Storage is best effort, the sign-in still stands.
  }
  return signedIn;
}

export async function fetchProfile(auth: BetAuth): Promise<SignedIn | null> {
  const data = await callAuth({ action: 'profile', ...auth });
  if (!data || !data.profile || !data.session) return null;
  const signedIn: SignedIn = { profile: data.profile as Profile, session: data.session as Session, auth };
  try {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(signedIn));
  } catch {
    // Storage is best effort.
  }
  return signedIn;
}

// The stored sign-in, only while the signature is still fresh.
// The server accepts a signature up to 10 minutes old, so a
// stored one is used for 9 minutes, then a fresh sign is needed.
export function storedSignIn(wallet: string): SignedIn | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SignedIn;
    if (!parsed || !parsed.profile || !parsed.session || !parsed.auth) return null;
    if (parsed.session.wallet !== wallet) return null;
    const nowSecs = Math.floor(Date.now() / 1000);
    if (nowSecs - parsed.session.signed_at > 540) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function signOut(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // Nothing stored, nothing to clear.
  }
}
