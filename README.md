# Gerda, Solana Prediction Market

### Pick a time. Bet Yes or No. The oracle settles it.

**A yes or no USDC prediction market built on Solana.** Pick 30m, 1h, 4h or 1d, bet on whether SOL, ETH or BTC closes above the price it started at, at fixed house odds locked when you bet. No human resolver, no AMM. Markets keep recurring, the next one starts automatically when the last one closes.

[![Rust](https://img.shields.io/badge/Rust-1.100-000000?style=flat-square&logo=rust)](https://www.rust-lang.org/) [![Solana Devnet](https://img.shields.io/badge/Solana-Devnet-9945FF?style=flat-square&logo=solana)](https://explorer.solana.com/address/13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv?cluster=devnet) [![USDC](https://img.shields.io/badge/USDC-Devnet-2775CA?style=flat-square)](https://www.circle.com/usdc) [![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

**Deployed program · No human resolver · House odds · Mobile-ready**

Built for the **Solana Perps and Prediction Markets Hackathon**

### [Live app](https://gerda-gold.vercel.app) · [Program on Solana Explorer](https://explorer.solana.com/address/13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv?cluster=devnet) · [GitHub](https://github.com/iamsuperfly/Gerda)

---

## Table of contents

- The 60-second pitch
- How it works
- Why Solana
- Program
- Market model
- How odds are priced
- Tech stack
- Quick start
- Environment variables
- Keeper setup
- Deploying your own program
- Hackathon alignment
- License

---

## The 60-second pitch

Creating a prediction market today means finding liquidity, setting odds, and trusting someone to resolve it by hand. For a short market, like will SOL, ETH or BTC go up in the next 30 minutes, that work costs more than the market is worth, so those markets never exist.

Gerda turns it into three steps:

1. **Pick a time**, 30m, 1h, 4h or 1d. The market is already there.
2. **Bet Yes or No**, devnet USDC only. Odds are fixed at bet time, payout is stake times odds, capped at 100 USDC.
3. **Claim your winnings**, Gerda pays winners stake times their locked odds. The Pyth oracle settles it, nobody resolves by hand.

Solana makes this practical: fees are tiny, settlement is fast, and a market works with just two people, because the house takes the other side of every bet instead of trading against an AMM.

---

## How it works

| Step | What happens | Onchain? |
| --- | --- | --- |
| **Pick** | Choose 30m, 1h, 4h or 1d. The market for that time is already live. | No, read only |
| **Bet** | Bet devnet USDC on Yes or No. One position per bettor per market, one side only. | Yes, `PlaceBet` |
| **Resolve** | Anyone can settle it, using the first Pyth price published within the pin after close, 90 seconds for SOL and BTC, 360 seconds for ETH, because the ETH feed publishes about every 311 seconds. A price published before close is rejected, a price published from close to close plus the pin settles, a price published after the pin is rejected. No human picks the price. | Yes, `Resolve` |
| **Claim** | Gerda pays winners stake times their locked odds, capped at 100 USDC. Losers get nothing back. If nobody bet on the winning side, the house keeps every stake. | Yes, `Claim` |
| **Cancel** | If no price lands in the window, the market stays open until the grace deadline, then anyone can cancel after 7 days and every bettor gets a full refund by claiming. A bettor who does nothing keeps the refund waiting on their position, nothing is paid automatically, they claim it when they come back. | Yes, `CancelStale` |

If the Pyth price is not Fully verified, or its confidence is above 1%, Resolve fails and the market stays open until the grace period ends.

Settlement, the pin rule: Resolve accepts only a Pyth price whose publish time is in the window from close to close plus the pin, 90 seconds for SOL and BTC, 360 seconds for ETH, because the ETH feed publishes about every 311 seconds. A price published before close is rejected with OraclePriceTooOld. A price published after the pin is rejected with SettlementWindowPassed. If no price lands in that window, Resolve fails, the market stays open until the grace deadline, then anyone can cancel it after 7 days with CancelStale, and bettors claim a full refund of their stake with Claim. A bettor who does nothing loses nothing, the refund waits on their position until they claim it. Resolve called before close fails with TooEarlyToResolve, and CancelStale called before the grace deadline fails with TooEarlyToResolve. The wider ETH pin is the honest trade: the settlement price can be up to 6 minutes after close, so on a fast move it can differ from the price at close, and it can flip an outcome the close price would not. That is worse pinning than 90 seconds, and far better than leaving 3 in 4 ETH markets stuck: at the 90 second pin ETH resolved only 4 of 17 closes, 24 percent, between the 5 Dec redeploy and 04:30 WAT 6 Dec, while SOL resolved 17 of 17 and BTC 7 of 17, the BTC misses were the keeper waiting on ETH first, not the feed. The keeper now runs one task per feed, wait then send that feed's Resolve at once, all feeds in parallel, after the 05:00 WAT 6 Dec close showed the earlier parallel-wait version still stranding BTC: all three ETH markets resolved, all three BTC markets failed with SettlementWindowPassed, because the BTC Resolves were sent minutes after the BTC wait finished, once the BTC feed account held a price published past close plus 90.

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
| **Tests** | 38 passed, 0 failed, `cargo test` |

---

## Market model

| Asset | Market | Question | Series base id |
| --- | --- | --- | --- |
| SOL | 30m | Will SOL close above $X in 30m? | 5000000 |
| SOL | 1h | Will SOL close above $X in 1h? | 6000000 |
| SOL | 4h | Will SOL close above $X in 4h? | 7000000 |
| SOL | 1d | Will SOL close above $X in 1d? | 8000000 |
| ETH | 30m | Will ETH close above $X in 30m? | 15000000 |
| ETH | 1h | Will ETH close above $X in 1h? | 16000000 |
| ETH | 4h | Will ETH close above $X in 4h? | 17000000 |
| ETH | 1d | Will ETH close above $X in 1d? | 18000000 |
| BTC | 30m | Will BTC close above $X in 30m? | 25000000 |
| BTC | 1h | Will BTC close above $X in 1h? | 26000000 |
| BTC | 4h | Will BTC close above $X in 4h? | 27000000 |
| BTC | 1d | Will BTC close above $X in 1d? | 28000000 |

- Market ids: SOL 30m base 5000000, 1h 6000000, 4h 7000000, 1d 8000000; ETH 15000000, 16000000, 17000000, 18000000; BTC 25000000, 26000000, 27000000, 28000000. Id equals base plus floor(now divided by duration).
- Close times are aligned to UTC epoch boundaries.
- Price strictly above the threshold means Yes wins, otherwise No wins.
- Gerda pays winners stake times their locked odds, capped at 100 USDC. Losers get nothing back.

---

## How odds are priced

The price is lognormal around the live Pyth price. p_yes = Phi(ln(price / threshold) / sigma_tau), where sigma_tau = sigma_hourly x sqrt(tau / 3600) and tau is the seconds left, floored at 30 seconds.
Sigma is keeper computed realised vol, 25 percent 60 minute plus 75 percent 7 day, clamped 0.5 to 2.0 percent per hour, stored on the market at creation. The hardcoded fallback is SOL 3.0 percent, ETH 1.0 percent, BTC 0.8 percent per hour.
Inventory skew moves the odds from the capped liability owed on each side, weight 0.35, scale 50 USDC. The skew reads the aggregate book for the asset, summed across all four open markets of that asset, so a pile on across durations shortens the odds on every duration of that asset. The side the house owes most on shortens.
Aggregate exposure cap, fix 3, 5 Dec 2026: total capped payout owed on one side of one asset, summed across all four open markets of that asset, at most 150 USDC. When the cap binds the bet is refused and the page says the house limit is reached, the market stays open for bets on the other side. 150 USDC is about 11 percent of the payout pool, 1357.84 USDC at 22:05 WAT 5 Dec 2026, so the worst case across all three assets is 450 USDC, a third of the pool.
Overround is 5 percent. Odds are clamped 1.01x to 50.00x and locked on chain at bet time.
Payout is min(stake x locked odds, 100 USDC). The program recomputes the odds, PlaceBet takes only side and amount, no odds argument, so no caller can set their own odds.
A single bet and a multi slip both cap the useful stake at 100 divided by the odds, so a stake above the cap is wasted. At 36.96x the max single stake is 2.71 USDC.

The site shows the implied probability next to every odds figure, for example 65% next to 1.46x, from the same odds the program locks, and a public list of the last ten settled markets, with the asset, duration, threshold, close price, winner, and the odds offered.

---

## Tech stack

- **Smart contract**, Native Rust, no Anchor, deployed on Solana Devnet
- **Frontend**, React 19 + Vite + TypeScript
- **Onchain**, @solana/web3.js, Phantom and Solflare via wallet adapter, devnet only
- **Oracle**, Pyth SOL/USD, ETH/USD, BTC/USD, sponsored push feeds, Fully verified only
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
- ETH/USD feed id: `ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace`
- ETH/USD push-feed account: `4Ruku1Seg5iaUQT9pQmbfR9RB1r4iYWmiZhrh9A2idwo`, shard 1
- BTC/USD feed id: `e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43`
- BTC/USD push-feed account: `4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo`, shard 0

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
| Working end to end demo | Program deployed, 12 markets live on devnet, frontend builds |
| Reason it belongs on Solana | Tiny fees, fast settlement, no liquidity needed |
| Built during the hackathon | Built 4 Dec 2026, inside the 1 to 8 Dec window |
| Public repo | https://github.com/iamsuperfly/Gerda |
| Live demo | Live: https://gerda-gold.vercel.app |
| Demo video | Pending: Under 3 minutes, not recorded yet |
| Submission | Pending: Deadline Tue 8 Dec 2026, 22:00 WAT |

---

## License

MIT

Note: RUN_LOG.md is a local working log only, it is not pushed to GitHub from 5 Dec 2026 onward.
