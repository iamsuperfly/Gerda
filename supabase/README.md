# Gerda Supabase

Project: Gerda
Project URL: https://qnhjozcvuniybiqstyax.supabase.co
Project ref: qnhjozcvuniybiqstyax
Region: West EU (Ireland), eu-west-1
Plan: Free, Nano
Account: sendamailtosuperfly@gmail.com
Status: ready, empty, no tables yet (created 4 Dec 2026)

## What lives here

`migrations/` holds the schema, one SQL file per change, in date
order. The file in GitHub is the source of truth. The Supabase
dashboard only runs it, never the other way round. Do not change
the schema by clicking in the dashboard without writing the
change here first.

Current migration:

- `migrations/20261204_create_users_bets_share_codes.sql`
  Creates `users`, `bets`, and `share_codes`, with indexes and
  Row Level Security enabled on all three.

## What each table is for, in plain language

- `users`: one row per wallet that has signed in to Gerda. The
  wallet address is the key. It keeps when Gerda first saw the
  wallet, when it was last seen, how many bets it placed, how
  much it staked in total, how many wins and losses, and its
  referral code.
- `bets`: one row per single bet, saved by the server after the
  bet lands on chain. This is the record My bets reads, so the
  site does not have to scan the chain for past markets. One row
  per wallet and market, because the program allows one position
  per bettor per market. It keeps the market, the time frame
  (30m, 1h, 4h, 1d), the mode (parimutuel or house), the side
  (Yes or No), the stake, the locked odds, the threshold, the
  close time, the result, and whether it was claimed.
- `share_codes`: one row per shared bet. A user places a bet,
  gets a short code, shares it, and a friend opens the link,
  sees the same bet, and can copy it. The code is the key. It
  keeps the market, side, stake, odds, threshold, and close
  time, and it expires at market close.

What is NOT in this migration, on purpose:

- Multi bets: a future migration only. A multi bet needs its own
  table, or a group id on bets, plus a new program instruction.
- ETH and BTC: a future migration only. Adding ETH and BTC needs
  an asset column on bets and share codes, plus separate Pyth
  feeds in the program.

## How the tables are protected

Row Level Security is on for all three tables, and the policies
are closed by default. With RLS on and no policy allowing an
action, that action is denied.

- `users`: no direct access for anyone using the anon key. No
  SELECT, INSERT, UPDATE, or DELETE policy. The Vercel server,
  with the service role key, is the only reader and writer.
- `bets`: same, no direct access for anyone using the anon key.
  The server is the only reader and writer.
- `share_codes`: one public read only, anon SELECT by code, so
  a shared link works without signing in. No anon INSERT,
  UPDATE, or DELETE. Writes are server side only. Honest limit:
  RLS cannot tell whether the caller filtered by code, so the
  SELECT policy also technically allows listing codes. That is
  accepted because a share code row holds nothing private: the
  market, side, stake, odds, and threshold are all public on
  chain anyway, the code is random, and there is no personal
  data in the row.

Why this is closed: the anon key is public by design, it is
meant to be in the browser, and it is not a secret. The
protection is the policies, not the key. IPIN's pots table had
RLS on but its policies were open to anonymous read and insert,
so anyone who opened the site could read every pot and plant a
fake pot row. Gerda does the opposite: closed by default, and
the server checks the signed wallet message before writing
anything.

The service role key, the anon key, and the database password
are never in this repo, never in the SQL, and never in this
README. The service role key lives server side only, in Vercel
env vars.

## How to apply

Option 1, dashboard (simplest, no install):

1. Open the project dashboard.
2. Open the SQL Editor.
3. Open `migrations/20261204_create_users_bets_share_codes.sql`
   from this repo, copy the whole file, paste it into the SQL
   Editor, and run it.
4. Check the Tables page: `users`, `bets`, and `share_codes`
   should all be there, with RLS enabled.

Option 2, Supabase CLI:

1. Install the Supabase CLI and link the project.
2. Put this file in `supabase/migrations/` (it is already there
   in the repo).
3. Run the migration with the CLI. Do not edit the file after
   it has been applied; write a new migration file instead.

After applying, verify in the dashboard: three tables, RLS on
for each, one policy only, `share_codes_anon_select_by_code`
on `share_codes`, no policies on `users` or `bets`, and the
indexes listed in the migration file.
