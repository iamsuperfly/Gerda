# Run log, Gerda, built 4 Dec 2026

Built in code, not via Arc Studio. Arc Studio confirmed it cannot write
Solana program source; it left only a written spec in its project, which
was not retrievable from this machine. The spec was reconstructed from
the task brief and is documented in SPEC.md.

## Constants verified live on devnet, 4 Dec 2026 ~08:07 UTC

- Devnet USDC mint `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`:
  account exists, owner is the SPL Token program, decimals 6.
- Pyth Core receiver `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`:
  docs.pyth.network contract-addresses, same on mainnet and devnet.
- SOL/USD feed id `ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`:
  Pyth price-feed-ids page.
- SOL/USD sponsored push-feed account
  `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`, read live on devnet:
  owner is the Pyth receiver, discriminator `22f123639d7ef4cd`,
  feed id matches SOL/USD, Full verification, price $66.75567025,
  confidence $0.0316 (0.047%, under the 1% limit), published
  2026-12-04 08:07:54 UTC.
- Pyth Pro program `pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt` is a
  different product (carries a signed price inside a transaction, stores
  nothing). Not used; this program reads the stored Core price.

## Program verification

- `cargo test` (program): **11 passed, 0 failed.**
  - Market Borsh size is exactly 343 bytes; Position is exactly 90 bytes.
  - Oracle parsing with live devnet values: $66.75567025 converts to
    66,755,670 micro USD; confidence 0.047% passes the 1% limit.
  - Rejects wrong feed id, Partial verification, confidence over 1%,
    non-positive price, bad exponent.
  - Parimutuel split: 30 of 60 winning stake in a 100 pot pays 50.
  - Micro-USD conversion edges pass.
- `cargo build-sbf`: **succeeded**, `target/deploy/solana_prediction_market.so`,
  114K, ELF eBPF. Built with the Solana CLI installed here (Agave).
- Program id `13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv`:
  `program/keypair.json` pubkey matches `declare_id!` in `src/lib.rs`
  and `VITE_PROGRAM_ID` in `frontend/.env.example`. Verified with
  `solana-keygen pubkey`.
- Warnings: 4 harmless `unexpected cfg` warnings from solana-program
  1.18's entrypoint macro on Rust 1.100.1; silenced with
  `#![allow(unexpected_cfgs)]` in `src/lib.rs`.

## Frontend verification

- `npm run typecheck` (tsc): **passes, no errors.**
- `npm run build` (Vite): **passes**, `dist/` produced (691K main chunk,
  expected for web3.js + wallet adapter; chunk-size warning only).
- Note: the app was moved to React 19 during the build. The wallet
  adapter ships nested React 19 type definitions that clash with React
  18 types and fail typecheck; React 19 everywhere fixed it.

## Fixes found while building

- spl-token ships its own program entrypoint. Depending on it without
  `features = ["no-entrypoint"]` makes host builds and tests fail with
  a duplicate `entrypoint` symbol at link time. Fixed in Cargo.toml.
- `cargo build` (host target) cannot link a Solana cdylib; the real
  build is `cargo build-sbf`. Documented in README.md.
- `cargo build-sbf` auto-generates a different keypair in
  `target/deploy/`. It was removed: deploy must use
  `program/keypair.json` (`--program-id keypair.json`), or the on-chain
  id will not match the frontend and the `declare_id!`.

## Still untested (no live deploy yet)

- **No on-chain end-to-end test.** The program has not been deployed;
  Superfly deploys it himself. After deploy, the flow to test on devnet
  is: create market (id 0) -> bet Yes and No from two wallets ->
  wait for close -> resolve inside the 10-minute window -> claim for
  both sides -> cancel path after 7 days on a second market.
- No integration test against `solana-test-validator` was run here.
- The frontend has not been run against a deployed program (no program
  account exists yet on devnet at this id).
- Dust behaviour after claims (a few base units left in the vault) is
  by design, not yet observed on chain.
- The 21 error codes are this implementation's numbering (SPEC.md).
  The Arc Studio Appendix A document was not retrievable, so the
  numbering is not claimed to match it byte for byte.

## Tooling installed for this build (this machine only)

- Rust stable 1.100.1 via rustup (minimal profile).
- Solana CLI (Agave, stable) via the Anza installer, in
  `~/.local/share/solana/install/active_release/bin`.
- Node 24 was already present; frontend deps installed with npm.

## Switch to Gerda as the entry, 4 Dec 2026 ~10:38 WAT

Superfly switched the Perps hackathon entry to this prediction market.
Sedge Fund is now the backup, `~/workspace/perps-funding-agent/` was
not touched. Public name is now Gerda, frontend title and heading,
README title, GitHub repo name iamsuperfly/gerda. The local folder
path is unchanged, that is only a local path, not the public name.

### Program re-verified, 4 Dec 2026 ~10:38 WAT

- `cargo test`: 11 passed, 0 failed, same as before.
- `cargo build-sbf`: succeeded, `target/deploy/solana_prediction_market.so`, 114K.
- Program id: `13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv`, `solana-keygen pubkey program/keypair.json` matches `declare_id!` in `src/lib.rs` and `VITE_PROGRAM_ID` in `frontend/.env.example`.
- Package renamed `solana-prediction-market` to `gerda` in `program/Cargo.toml`, `Cargo.lock` regenerated by the test run, no old name left in source.
- `.gitignore` at repo root now covers `**/keypair.json`, `program/target/`, `node_modules/`, `frontend/dist/`, `.env`. `program/keypair.json` was checked, it is gitignored and was not pushed anywhere.

### Live numbers rechecked, 4 Dec 2026 ~10:38 WAT, devnet RPC

- Pyth push-feed account `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`, slot 529341267, owner is the Pyth receiver `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`, discriminator matches, verification 1 (Full), feed id matches `ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`.
- Live SOL price: $66.894475, confidence 0.0444%, published 2026-12-04 09:37:51 UTC, about 20 seconds old at check time. Under the 1% confidence limit, above the $70 threshold is No at this price, below it is Yes, strictly above $70 wins Yes.
- Devnet USDC mint `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`: exists, owner is the SPL Token program, decimals 6.
- Program account `13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv` on devnet: None, not deployed yet, as expected. Superfly deploys it himself.

### Frontend re-verified and redesigned, 4 Dec 2026 ~10:40 WAT

- `npm run typecheck`: passes, no errors. One real bug found and fixed while redesigning: three Resolve/Cancel/Claim buttons had an extra closing parenthesis in their inline handlers, typecheck failed, fixed to return a Transaction from a block body.
- `npm run build`: passes, Vite 5.4.21, `frontend/dist/` produced, main chunk 695K (web3.js plus wallet adapter, chunk size warning only), CSS 10K.
- Frontend package renamed to `gerda-frontend` in `frontend/package.json` and `package-lock.json`.
- Rich redesign, from the four sites Superfly likes:
  - CSI Labs: black canvas, one saturated yellow (#ffd400), yellow logo block, mono evidence log at the top with live price and verdict highlighted, statement headline "Will SOL close above $70? Every price leaves a trail." with the second part in yellow italic Georgia serif, huge counter strip, yellow tape strip scrolling with live rates.
  - Bored.com / neubrutalism: flat colour, thick 3px outlines, hard offset shadows, square corners, oversized display type (44px mobile headline, 56px price, 68px desktop headline), colour by category, green Yes block, amber No block, yellow price card.
  - Hook Check: one job, three numbered steps, plain language: 01 Create the market, 02 Bet Yes or No, 03 Claim your share.
  - Silicon Valley: every number carries provenance, new "On the record" section with program id, network, USDC mint, feed id, live price, confidence limit, settlement window and grace period.
  - Motion is intentional only: live dot pulse, tape scroll. All motion is off under prefers-reduced-motion.
- Mobile first kept: 390px and 1280px headless screenshots checked, header, evidence log, headline, steps, tape, counters and price card all readable at 390px, no horizontal overflow, top sections stack, desktop shows 3-column steps and 4-column counters.
- Caveat, headless shell only: in the headless screenshots the live price shows "Loading", because the headless shell fetch to api.devnet.solana.com failed with "Failed to fetch". The same price was returned fine by direct RPC curl from this machine at the same time ($66.894475), so this looks like a headless environment limit, not a code bug. It has not been verified in a real browser yet, check it after Vercel deploy.
- No em dashes anywhere in source, docs or rebuilt frontend output, verified with grep, zero left. No hackathon, demo or paper wording visible in the frontend UI.

### Vercel readiness

- Repo root `vercel.json`: build command `cd frontend && npm install && npm run build`, output directory `frontend/dist`, framework null.
- `frontend/vercel.json`: framework Vite, output directory `dist`.
- No env vars needed for a basic deploy, defaults in code point at devnet and the program id above. Set `VITE_PROGRAM_ID` in Vercel only if the program id ever changes.
- Superfly imports the repo in the Vercel dashboard himself, same as sedge-beta.vercel.app was done.

### Still missing for submission

- GitHub repo `iamsuperfly/gerda`: Superfly must create the empty public repo first, the GitHub connector cannot create repos. Then push this folder, main branch.
- Program deployment to devnet: Superfly, steps in README.md, `solana program deploy --program-id keypair.json target/deploy/solana_prediction_market.so`.
- Vercel import: Superfly, steps in README.md.
- On-chain end-to-end test after deploy: create market id 0, bet Yes and No, resolve in the 10 minute window, claim, cancel path after 7 days on a second market. Not yet possible, program is not deployed.
- Demo video, under 3 minutes.
- Registration and submission, deadline Tue 8 Dec 2026 22:00 WAT.
- Sedge Fund remains the backup entry if Gerda cannot be deployed and tested in time.

## Deploy attempt by Muse in the VM, 4 Dec 2026 ~10:53 WAT, NOT DEPLOYED

Superfly asked if Muse can create a wallet, claim devnet SOL and deploy it, instead of him deploying. Remix will NOT work, it is Ethereum and EVM only, not Solana. Wallet Connect alone cannot deploy a Solana program, it signs dapp transactions, it does not upload program code. Deploy needs Solana CLI, which was used here.

### What was done

- Solana CLI was already installed in this VM, in `~/.local/share/solana/install/active_release/bin`, version solana-cli 4.4.2 (Agave). It was not on PATH, so the full path was used. No install script was needed. `cargo` 1.100.1, `rustc` 1.100.1.
- New devnet deploy wallet created with `solana-keygen new`, separate from any other wallet. Public key: `2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb`. Secret key stored only in `hidden_files/deploy-wallet.json`, mode 600, folder mode 700. Never pushed, never put in the repo. `hidden_files/` was added to `.gitignore`.
- Solana config set to devnet, `https://api.devnet.solana.com`, keypair set to that new wallet. Balance checked: 0 SOL.
- Program keypair checked, NOT overwritten: `solana-keygen pubkey program/keypair.json` returns `13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv`, matching `declare_id!` in `src/lib.rs`.
- Program rebuilt with `cargo build-sbf`, succeeded, `target/deploy/solana_prediction_market.so`, 114K, ready to deploy. No new program keypair was generated.

### What failed, the airdrop

- `solana airdrop 2` failed: "airdrop request failed. This can happen when the rate limit is reached."
- `solana airdrop 1` tried again after 10 seconds, same error.
- Direct RPC call `requestAirdrop` to `https://api.devnet.solana.com` returned HTTP 410: "The RPC faucet is closed on this cluster. Request test SOL at https://faucet.solana.com".
- Other public RPCs tried for `requestAirdrop`, Ankr devnet, Alchemy demo, Metaplex devnet, OnFinality devnet: no response or request error, no SOL received.
- This is not a rate limit that waiting fixes. The public RPC faucet was switched off on 11 Nov 2026, per Solana dev posts. The CLI error message hides that.
- Balance after all attempts: 0 SOL. No deploy transaction was sent. Nothing was faked.

### Blocker, and the next step

- Deploy is blocked on devnet SOL funding only. The program is built and ready, the wallet is ready, the deploy command is ready.
- The SOL must come from the web faucet at https://faucet.solana.com, which needs a browser, and it offers a higher limit after GitHub sign in. That is a browser task for the parent agent, or Superfly claims it himself.
- Faucet address to fund: `2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb`, devnet, 2 SOL is enough to deploy a 114K program.
- Once the balance is above 0, deploy with this one command, from `~/workspace/solana-prediction-market/program/`:
  `solana program deploy --program-id keypair.json target/deploy/solana_prediction_market.so`
- Then verify with `solana program show 13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv` and check the program account on devnet, and log the transaction signature, slot and explorer link here. Do NOT create a market, bet, or spend USDC yet, deploy only.
- No em dashes in this log section.

## Deploy DONE, 4 Dec 2026 about 11:06 WAT, by Muse in the VM
- Deploy wallet 2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb funded by Superfly with 0.799814525 SOL. Hook gerda-wallet-watch woke on the funding.
- First deploy attempt failed after about 196s: Data writes to account failed, Custom error, Max retries exceeded. Buffer account 8y6asusuLcxbarbyBFgwZnykeYrbYbW8RX4AM7Mx6rFb was created with 0.300175475 SOL rent, partial write, wallet balance fell to 0.49962905 SOL.
- Resumed with the recovered buffer keypair (stored only in hidden_files/buffer-keypair.json, mode 600) and --use-rpc. Second attempt succeeded in about 19s.
- Program Id: 13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv
- Deploy signature: hRAyMAFjVnptaFiJHX4oTd7bovx8FHHcAK8WGdASqyZd6aNmgaTHKMhcghH6yC9zDzEMkfaLX2xBwwwWE21LNpF
- Slot: 529348273, transaction err: None
- Verified with solana program show: Owner BPFLoaderUpgradeab1e11111111111111111111111, ProgramData GiHG6MsZDiXumqKMm4kCXKjvFtkRzB88BmmtSh8iJm58, Authority 2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb, Data Length 116400 bytes, ProgramData balance 0.300175475 SOL
- Deploy wallet balance after deploy: 0.49861675 SOL
- Explorer: https://explorer.solana.com/address/13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv?cluster=devnet
- Tx: https://explorer.solana.com/tx/hRAyMAFjVnptaFiJHX4oTd7bovx8FHHcAK8WGdASqyZd6aNmgaTHKMhcghH6yC9zDzEMkfaLX2xBwwwWE21LNpF?cluster=devnet
- Next: create market id 0, bet, resolve, claim. Not done yet.

## Dev UI cleanup, 4 Dec 2026 about 11:17 WAT, App.tsx only, not pushed
Removed from the visible UI, at Superfly's request, in frontend/src/App.tsx only. Lib files untouched, product logic untouched.
- Deleted the whole ON THE RECORD section: program ID, network, devnet USDC mint, SOL/USD feed id, confidence limit, settlement window, grace period.
- Deleted market and vault addresses in mono text, creator address input, market id input, Load market button. Market id 0 now loads automatically, creator defaults to the connected wallet. If no wallet is connected, the page says Connect a wallet to see the market.
- Deleted price confidence, age in seconds, publish time, Fully verified, DEVNET USDC ONLY, PYTH labels from the evidence log, tape, and price card. Only the live SOL price number and the $70 threshold remain.
- Deleted the 10m Settle window counter. Counters now are Threshold $70, Pot USDC, Yes %.
- Deleted the create market note about devnet SOL, Circle faucet, and creator stored on chain. Button now just says Create market.
- Deleted the resolve and claim explanation about the 10 minute window, Pyth price window, and 7 day cancel. Replaced with one plain sentence: When the market closes, anyone can settle it, then winners claim their share.
- Deleted the Cancel stale button from the main UI.
- Deleted transaction signatures from notices. Success now says Confirmed, failure says Failed, try again.
- Footer now only says: Gerda is a prediction market. No real money is involved. Repo name removed.
- Kept working: live SOL price, market question, odds, pot, Yes/No bet, create market, resolve, claim, wallet connect.
- Verification: npm run typecheck passes, npm run build passes (692K main chunk). Grep of App.tsx for program ID, feed id, USDC mint, vault, devnet, settle window, grace period, 10 minutes, 7 days, Circle faucet, ON THE RECORD, repo name: zero matches except the import path './lib/pyth' on line 23, which is code, not visible text. Grep of the built bundle for ON THE RECORD, DEVNET, Cancel stale, Load market, Creator address, Market id, 10 minutes, 7 days: all gone. Remaining program ID, USDC mint, feed id, and RPC URL in the bundle are internal constants in lib/solana.ts and lib/pyth.ts, needed by the code, not shown on screen. No em dashes in App.tsx or in this log section.
- Not pushed to GitHub, left for the main agent to push.
