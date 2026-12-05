# Gerda, Solana Prediction Market

### Pick a time. Bet Yes or No. The oracle settles it.

**A yes or no USDC prediction market built on Solana.** Pick 30m, 1h, 4h or 1d, bet on whether SOL, ETH or BTC closes above the price it started at, at fixed house odds locked when you bet. No human resolver, no AMM. Markets keep recurring, the next one starts automatically when the last one closes.

[![Rust](https://img.shields.io/badge/Rust-1.100-000000?style=flat-square&logo=rust)](https://www.rust-lang.org/) [![Solana Devnet](https://img.shields.io/badge/Solana-Devnet-9945FF?style=flat-square&logo=solana)](https://explorer.solana.com/address/13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv?cluster=devnet) [![USDC](https://img.shields.io/badge/USDC-Devnet-2775CA?style=flat-square)](https://www.circle.com/usdc) [![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

**Deployed program · No human resolver · House odds · Mobile-ready**

Built for the **Solana Perps and Prediction Markets Hackathon**

### [Live app](https://vercel.com/new/import?framework=vite&path=frontend&project-name=frontend&provider=github&s=https%3A%2F%2Fgithub.com%2Fiamsuperfly%2FGerda&import-source=import-candidates-email) · [Program on Solana Explorer](https://explorer.solana.com/address/13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv?cluster=devnet) · [GitHub](https://github.com/iamsuperfly/Gerda)

---

## Table of contents

- The 60-second pitch
- How it works
- Why Solana
- Program
- Market model
- Tech stack
- Quick start
- Environment variables
- Keeper setup
- Deploying your own program
- Hackathon alignment
- License

---

## The 60-second pitch

Creating a prediction market today means finding liquidity, setting odds, and trusting someone to resolve it by hand. For a short market, like will SOL go up in the next 30 minutes, that work costs more than the market is worth, so those markets never exist.

Gerda turns it into three steps:

1. **Pick a time**, 30m, 1h, 4h or 1d. The market is already there.
2. **Bet Yes or No**, devnet USDC only. Odds are fixed at bet time, payout is stake times odds, capped at 100 USDC.
3. **Claim your winnings**, winners are paid stake times their locked odds from the house pool. The Pyth oracle settles it, nobody resolves by hand.

Solana makes this practical: fees are tiny, settlement is fast, and a market works with just two people, because the house takes the other side of every bet instead of trading against an AMM.

---

## How it works

| Step | What happens | Onchain? |
| --- | --- | --- |
| **Pick** | Choose 30m, 1h, 4h or 1d. The market for that time is already live. | No, read only |
| **Bet** | Bet devnet USDC on Yes or No. One position per bettor per market, one side only. | Yes, `PlaceBet` |
| **Resolve** | Anyone can settle it in the 10 minutes after close, using a Pyth price published in that window. | Yes, `Resolve` |
| **Claim** | Winners get stake times their locked odds from the house pool, capped at 100 USDC. Losers get nothing back. If nobody bet on the winning side, the house keeps every stake. | Yes, `Claim` |
| **Cancel** | If nobody resolves in time, anyone can cancel after 7 days and every bettor gets a full refund. | Yes, `CancelStale` |

If the Pyth price is not Fully verified, or its confidence is above 1%, Resolve fails and the market stays open until the grace period ends.

---

## Why Solana

- **Tiny fees**, a bet costs cents in devnet SOL, not dollars in ETH.
- **Fast settlement**, markets close and resolve in minutes, not days.
- **No AMM needed**, the house takes the other side of every bet, so a market works with two people, no market maker.
- **Same tooling**, Rust, Solana CLI, Phantom and Solflare all work without modification.

---

## Program

| | |
| --- | --- |
| **Address** | `13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv` |
| **Chain** | Solana Devnet |
| **Verified** | [Solana Explorer](https://explorer.solana.com/address/13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv?cluster=devnet), executable, owner BPFLoaderUpgradeab1e11111111111111111111111 |
| **Deploy tx** | `2RkR1D13PpWH3GH51KTqdjX9kchX3kYYW82qQ4oL4zJBrQrXtLwQWWuaqhR2Kp1GYmmKLQUm7RrrNzSFZu5umTL` |
| **Deploy slot** | 529354611 |
| **Source** | `program/src/lib.rs` |
| **Tests** | 12 passed, 0 failed, `cargo test` |

---

## Market model

| Market | Question | Threshold | Close |
| --- | --- | --- | --- |
| 30m | Will SOL close above $X in 30m? | Live SOL price at start, to two decimals | Start plus 30 minutes |
| 1h | Will SOL close above $X in 1h? | Live SOL price at start, to two decimals | Start plus 1 hour |
| 4h | Will SOL close above $X in 4h? | Live SOL price at start, to two decimals | Start plus 4 hours |
| 1d | Will SOL close above $X in 1d? | Live SOL price at start, to two decimals | Start plus 1 day |

- Market ids: 30m base 1000000, 1h base 2000000, 4h base 3000000, 1d base 4000000. Id equals base plus floor(now divided by duration).
- Close times are aligned to UTC epoch boundaries.
- Price strictly above the threshold means Yes wins, otherwise No wins.
- Winners are paid stake times their locked odds, from the house pool, capped at 100 USDC. Losers get nothing back.
- The first market was: Will SOL close above $70 by Friday? Yes wins only if SOL closes strictly above $70.00.

Live markets on devnet, 4 Dec 2026:

| Market | Address |
| --- | --- |
| 30m, id 1997989, Will SOL close above $68 in 30m? | `EFxGdiyYpGDe3WWvKaAHSNhqqYJiqCroCTxBp3kXv8ox` |
| 1h, id 2498994, Will SOL close above $68 in 1h? | `6eMa9YfbPszwTCZTsnRdvnc2k68iAR6hjNwwvqXASyYV` |
| 4h, id 3124748, Will SOL close above $68 in 4h? | `2C8vuhC5vXmFLxAM1grCiXHEJTHUozqFpAAe9brf72WX` |
| 1d, id 4020791, Will SOL close above $68 in 1d? | `CC5YAdwKqu5BqjEn9NnCpoH1BLReM1oA1YndbrxfWc4` |

---

## Tech stack

- **Smart contract**, Native Rust, no Anchor, deployed on Solana Devnet
- **Frontend**, React 19 + Vite + TypeScript
- **Onchain**, @solana/web3.js, Phantom and Solflare via wallet adapter, devnet only
- **Oracle**, Pyth SOL/USD, sponsored push feed, Fully verified only
- **Keeper**, Node, runs every 5 minutes, creates the next market in each series
- **Deploy**, Vercel

---

## Quick start

```
git clone https://github.com/iamsuperfly/Gerda.git
cd Gerda
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173`.

You need in your wallet:

1. Devnet SOL for fees: https://faucet.solana.com (pick Devnet).
2. Devnet USDC to bet: https://faucet.circle.com (pick USDC, Solana Devnet).

---

## Environment variables

None needed. The two public values are hardcoded in `frontend/src/lib/solana.ts`, because they end up in the browser build anyway:

```
VITE_RPC_URL=https://api.devnet.solana.com
VITE_PROGRAM_ID=13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv
```

For Vercel: **Project Settings, Environment Variables**, add nothing. Import the repo and deploy.

Other verified constants, hardcoded in code, not env:

- Devnet USDC mint: `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`, 6 decimals
- Pyth Core receiver: `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`
- SOL/USD feed id: `ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`
- SOL/USD push-feed account: `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`

---

## Keeper setup

The keeper creates the next market in each series and settles the previous one. It runs one pass and exits, schedule it every 5 minutes.

```
cd keeper
npm install
npm start
```

It signs with `hidden_files/deploy-wallet-v2.json`, the deploy wallet. Never commit that file, it is in `.gitignore`. Cost is about 0.005 SOL rent per market, about 0.4 SOL a day at full speed. For a demo, run only 30m and 1h, or run the keeper for a few hours only.

The keeper confirms by polling over HTTPS, not by websocket, otherwise every run times out after creating one market in this VM.

---

## Deploying your own program

```
# 1. Point the CLI at devnet and make sure you have devnet SOL
solana config set --url https://api.devnet.solana.com
solana airdrop 2

# 2. Build the program (from this folder)
cd program
cargo build-sbf

# 3. Deploy with the keypair in this repo, so the program id matches
solana program deploy \
 --program-id keypair.json \
 target/deploy/gerda.so

# 4. Check it
solana program show 13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv
```

The program is deployed upgradeable by default, the wallet you deploy from stays the upgrade authority. Keep `program/keypair.json` safe, anyone with it can upgrade the program. Never push it, it is in `.gitignore`.

---

## Hackathon alignment

| Requirement | Status |
| --- | --- |
| Prediction market on Solana | Gerda, native Rust program, devnet |
| Real product people would use | Pick a time, bet, claim, markets keep recurring |
| Working end to end demo | Program deployed, 4 markets live on devnet, frontend builds |
| Reason it belongs on Solana | Tiny fees, fast settlement, no liquidity needed |
| Built during the hackathon | Built 4 Dec 2026, inside the 1 to 8 Dec window |
| Public repo | https://github.com/iamsuperfly/Gerda |
| Live demo | Pending: Vercel import, one click from the email link |
| Demo video | Pending: Under 3 minutes, not recorded yet |
| Submission | Pending: Deadline Tue 8 Dec 2026, 22:00 WAT |

---

## License

MIT

Note: RUN_LOG.md is a local working log only, it is not pushed to GitHub from 5 Dec 2026 onward.
