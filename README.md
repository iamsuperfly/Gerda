# Gerda, Solana Prediction Market (devnet)

Yes/no USDC prediction market on Solana devnet, resolved automatically by
the Pyth SOL/USD oracle. No human resolver, no real funds.

First market: **"Will SOL close above $70 by Friday?"** Yes wins only if
SOL closes strictly above $70.00.

Recurring markets are now the main flow: pick 30m, 1h, 4h or 1d, the
market for that time is already there, and the next one starts
automatically when it closes. See "Recurring markets" below. The
threshold is the live SOL price at market start, rounded to the
nearest dollar, so the question is "Will SOL close above $68 in 30m?"
and the next one, and the next one.

Gerda is now the Perps and Prediction Markets hackathon entry. Sedge Fund,
the funding rate arbitrage agent in `~/workspace/perps-funding-agent/`,
is the backup. Do not mix them.

Repo name for GitHub: **iamsuperfly/gerda**. The local folder is still
`~/workspace/solana-prediction-market/`, that is only a local path, not
the public name.

## What is in here

| Path | What it is |
|---|---|
| `SPEC.md` | Full spec: constants, rules, account layouts, seeds, instructions, error codes, Pyth layout. |
| `program/` | The Solana program (native Rust, no Anchor). |
| `program/src/lib.rs` | Entrypoint, program id. |
| `program/src/state.rs` | Market (343 bytes) and Position (90 bytes) accounts, seeds, verified constants. |
| `program/src/oracle.rs` | Pyth PriceUpdateV2 parsing, validation, parimutuel payout math. |
| `program/src/instructions.rs` | The five instructions: CreateMarket, PlaceBet, Resolve, CancelStale, Claim. |
| `program/src/errors.rs` | The 21 error codes (0-20). |
| `program/keypair.json` | Deploy keypair for the program id below. **Devnet only.** Keep it safe, anyone with it can upgrade the program. Never push it, it is in `.gitignore`. |
| `frontend/` | One-screen Vite + React app, wired to the program on devnet. Rich UI, Gerda branding. |
| `frontend/src/lib/solana.ts` | Program wiring: PDAs, account decoding, instruction builders. |
| `frontend/src/lib/pyth.ts` | Live SOL price from Pyth's sponsored push-feed account on devnet. |
| `frontend/src/App.tsx` | The one screen: live price, duration picker, market, bet, resolve, claim. |
| `frontend/src/lib/recurring.ts` | Duration series, market ids, threshold and question logic, shared with the keeper. |
| `keeper/` | Recurring market keeper, Node, devnet only. Creates the next market in each series and settles the previous one. |
| `keeper/recurring.mjs` | The keeper, one pass, dry run with `--dry-run`. |
| `keeper/README.md` | Keeper design, id layout, cost, schedule. |
| `vercel.json` | Vercel build config, frontend is built from `frontend/` and served from `frontend/dist`. |
| `RUN_LOG.md` | What was verified here, and what is still untested. |

## Program id

```
13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv
```

Devnet only. The keypair in `program/keypair.json` is the upgrade
authority. If you regenerate the keypair, update this id in
`program/src/lib.rs` and in `frontend/.env`.

## Verified constants

- Devnet USDC mint: `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` (6 decimals)
- Pyth Core receiver: `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`
- SOL/USD feed id: `ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`
- SOL/USD push-feed account (devnet): `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`

All four were checked live on devnet on 4 Dec 2026 (see SPEC.md and
RUN_LOG.md). Live price rechecked 4 Dec 2026 at 10:38 WAT: SOL
$66.894475, confidence 0.044%, Fully verified, published 20 seconds
before the check, slot 529341267.

## How Superfly deploys it to devnet

You need the Solana CLI and a devnet wallet with devnet SOL. No other
account or payment is needed. Superfly does this step himself, Muse
does not deploy.

```bash
# 1. Point the CLI at devnet and make sure you have devnet SOL
solana config set --url https://api.devnet.solana.com
solana airdrop 2

# 2. Build the program (from this folder)
cd program
cargo build-sbf

# 3. Deploy with the keypair in this repo, so the program id matches
solana program deploy \
  --program-id keypair.json \
  target/deploy/solana_prediction_market.so

# 4. Check it
solana program show 13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv
```

The program is deployed upgradeable by default, the wallet you deploy
from stays the upgrade authority.

## How to run the frontend

```bash
cd frontend
cp .env.example .env   # already points at devnet and the program id above
npm install
npm run dev            # open http://localhost:5173
npm run build          # production build, output in frontend/dist/
```

Frontend env, in `frontend/.env.example`:

```
VITE_RPC_URL=https://api.devnet.solana.com
VITE_PROGRAM_ID=13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv
```

You need in your wallet:

1. Devnet SOL for fees: https://faucet.solana.com (pick Devnet).
2. Devnet USDC to bet: https://faucet.circle.com (pick USDC, Solana Devnet, about 20 USDC per request, one request every 2 hours).

## Recurring markets

No manual market creation. Four series run in parallel:

- 30m, base id 1000000
- 1h, base id 2000000
- 4h, base id 3000000
- 1d, base id 4000000

Id = base + floor(now / duration). Close = (epoch + 1) * duration,
aligned to UTC epoch boundaries. Threshold = live SOL price at
creation, rounded to the nearest dollar. Question = "Will SOL close
above $X in 30m / 1h / 4h / 1d?"

The keeper in `keeper/` runs every 5 minutes. For each series it
checks if the current market already exists, and if not, and at
least 10 minutes are left before close, it creates it with the
deploy wallet as creator. A deterministic id means a second run can
never create a duplicate. It also tries to resolve the previous
epoch market if it is open, past close, and still inside the 10
minute settle window.

No program change was needed for the recurring design itself, the
deployed program already takes id, question, threshold and close
time. See RUN_LOG.md for the two client and program bugs found while
testing the keeper, and the redeploy that is now needed before the
keeper can create a market on devnet.

Cost: about 0.005 SOL rent per market, about 0.4 SOL a day at full
speed (48 + 24 + 6 + 1 markets). For a demo, run only 30m and 1h,
or run the keeper for a few hours only.

## How to use it (devnet flow)

1. Connect a wallet (Phantom or Solflare) in the frontend. Devnet only.
2. Pick a time, 30m, 1h, 4h or 1d. The market for that time is
   already there, created by the keeper. No manual creation.
3. Bet devnet USDC on Yes or No. Odds and pot update live. One position
   per bettor per market, one side only.
4. After close, anyone can press Resolve. It must happen within 10
   minutes of close, using a Pyth price published in that window. The
   frontend reads the live Pyth price from the chain. The keeper also
   tries to resolve it.
5. Winners press Claim and get their parimutuel share of the pot.
   Losers claim 0. If nobody resolves in time, anyone can Cancel after
   7 days and every bettor claims a full refund.

## How to deploy the frontend on Vercel (Superfly)

1. Superfly creates the empty public GitHub repo **iamsuperfly/gerda**
   first. The GitHub connector cannot create repos.
2. Push this folder to that repo, main branch. Do not push
   `program/keypair.json`, `program/target/`, `node_modules/` or
   `frontend/dist/`, all are in `.gitignore`.
3. In the Vercel dashboard, import `iamsuperfly/gerda`. The repo
   `vercel.json` builds the frontend from `frontend/` and serves
   `frontend/dist`. If Vercel asks for a root directory, set it to
   `frontend`, framework Vite, build command `npm run build`,
   output directory `dist`.
4. No env vars are needed for a basic deploy, `.env.example` values
   are the defaults in code. Set `VITE_PROGRAM_ID` in Vercel only if
   the program id ever changes.

## Rules in one paragraph

One market, one question, devnet USDC only. Bets close at the close time.
Resolve uses the Pyth SOL/USD price published in the 10 minutes after
close, confidence at most 1%, Fully verified only. Price strictly above
$70 means Yes wins, otherwise No wins. Winners split the pot in
proportion to stake, a few base units of dust can stay in the vault.
After 7 days an unresolved market can be cancelled and everyone gets
their stake back.

## Verification

See `RUN_LOG.md` for what passed here and what is still untested (no
live deploy yet, so no on-chain end-to-end test).

## Still missing for submission

- GitHub repo `iamsuperfly/gerda`, Superfly creates the empty public
  repo first, then the push.
- Program deployment to devnet, Superfly, steps above.
- Vercel import, Superfly, steps above.
- On-chain end-to-end test after deploy: create, bet Yes and No, resolve
  in the 10 minute window, claim, cancel path after 7 days.
- Demo video, under 3 minutes.
- Registration and submission on the hackathon page, deadline
  Tue 8 Dec 2026 22:00 WAT.
