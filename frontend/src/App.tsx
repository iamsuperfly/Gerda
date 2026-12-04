import { useCallback, useEffect, useMemo, useState } from 'react';
import { PublicKey, Transaction } from '@solana/web3.js';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { WalletMultiButton } from '@solana/wallet-adapter-react-ui';
import {
  FIRST_MARKET_QUESTION,
  FIRST_MARKET_THRESHOLD_MICRO_USD,
  GRACE_PERIOD_SECS,
  SETTLEMENT_WINDOW_SECS,
  SIDE_NO,
  SIDE_YES,
  baseUnitsToUsdc,
  cancelStaleIx,
  claimIx,
  connection as makeConnection,
  createMarketIx,
  decodeMarket,
  decodePosition,
  marketPda,
  microUsdToUsd,
  placeBetIx,
  positionPda,
  resolveIx,
  usdcToBaseUnits,
  vaultPda,
} from './lib/solana';
import { fetchLiveSolPrice, type LivePrice } from './lib/pyth';

const STATUS_LABEL = ['Open', 'Resolved', 'Cancelled'];
const PROGRAM_ID = '13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv';
const USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const FEED_ID = 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';

export default function App() {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const [livePrice, setLivePrice] = useState<LivePrice | null>(null);
  const [creatorInput, setCreatorInput] = useState('');
  const [marketId, setMarketId] = useState('0');
  const [market, setMarket] = useState<ReturnType<typeof decodeMarket> | null>(null);
  const [marketError, setMarketError] = useState('');
  const [position, setPosition] = useState<ReturnType<typeof decodePosition> | null>(null);
  const [betSide, setBetSide] = useState<number>(SIDE_YES);
  const [betAmount, setBetAmount] = useState('5');
  const [question, setQuestion] = useState(FIRST_MARKET_QUESTION);
  const [closeInput, setCloseInput] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');

  const creator = useMemo(() => {
    try {
      return new PublicKey(creatorInput || publicKey?.toBase58() || '');
    } catch {
      return null;
    }
  }, [creatorInput, publicKey]);

  const marketAddress = useMemo(() => {
    if (!creator) return null;
    try {
      return marketPda(creator, BigInt(marketId || '0'))[0];
    } catch {
      return null;
    }
  }, [creator, marketId]);

  const loadMarket = useCallback(async () => {
    if (!marketAddress) return;
    setMarketError('');
    const conn = makeConnection();
    const info = await conn.getAccountInfo(marketAddress);
    if (!info) {
      setMarket(null);
      setMarketError('No market at this address yet. Create it below.');
      return;
    }
    setMarket(decodeMarket(marketAddress, info.data));
    if (publicKey) {
      const [pos] = positionPda(marketAddress, publicKey);
      const posInfo = await conn.getAccountInfo(pos);
      setPosition(posInfo ? decodePosition(posInfo.data) : null);
    }
  }, [marketAddress, publicKey]);

  useEffect(() => {
    let stop = false;
    const tick = async () => {
      const price = await fetchLiveSolPrice(connection);
      if (!stop) setLivePrice(price);
    };
    tick();
    const t = setInterval(tick, 10_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [connection]);

  useEffect(() => {
    loadMarket();
  }, [loadMarket]);

  useEffect(() => {
    if (publicKey && !creatorInput) setCreatorInput(publicKey.toBase58());
    if (!closeInput) {
      const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
      setCloseInput(d.toISOString().slice(0, 16));
    }
  }, [publicKey, creatorInput, closeInput]);

  async function run(label: string, build: () => Promise<Transaction>) {
    if (!publicKey) {
      setNotice('Connect a wallet first.');
      return;
    }
    setBusy(label);
    setNotice('');
    try {
      const tx = await build();
      const sig = await sendTransaction(tx, connection);
      await connection.confirmTransaction(sig, 'confirmed');
      setNotice(`${label} confirmed: ${sig}`);
      await loadMarket();
    } catch (e) {
      setNotice(`${label} failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy('');
    }
  }

  const pot = market ? market.totalYes + market.totalNo : 0n;
  const yesOdds =
    market && pot > 0n ? Number((market.totalYes * 100n) / pot) : 50;
  const noOdds = 100 - yesOdds;
  const now = Math.floor(Date.now() / 1000);
  const canResolve =
    market !== null &&
    market.status === 0 &&
    now >= Number(market.closeTs) &&
    now <= Number(market.closeTs) + SETTLEMENT_WINDOW_SECS;
  const canCancel =
    market !== null &&
    market.status === 0 &&
    now >= Number(market.closeTs) + GRACE_PERIOD_SECS;
  const tapeText = livePrice
    ? `SOL $${livePrice.priceUsd.toFixed(2)}  |  YES ${yesOdds}%  |  NO ${noOdds}%  |  THRESHOLD $70.00  |  DEVNET USDC ONLY  |  PYTH FULLY VERIFIED  |  `
    : 'LOADING LIVE SOL PRICE FROM PYTH  |  DEVNET USDC ONLY  |  ';

  return (
    <div className="page">
      <header className="topbar">
        <div className="logo">GERDA<small>SOLANA PREDICTION MARKET</small></div>
        <div className="walletbtn"><WalletMultiButton /></div>
      </header>

      <div className="evidence">
        <span className="dot" />LIVE ON DEVNET{' '}
        {livePrice ? (
          <>SOL <b>${livePrice.priceUsd.toFixed(2)}</b> ± ${livePrice.confUsd.toFixed(4)} · {livePrice.ageSeconds}s old · <b>Pyth Fully verified</b></>
        ) : (
          <>loading live price from Pyth</>
        )}
        <br />Market: <b>{FIRST_MARKET_QUESTION}</b> Threshold <b>$70.00</b>, strictly above wins Yes
        <br />Verdict: <b>no human resolver</b>, the Pyth oracle settles it
      </div>

      <h1 className="hero">Will SOL close above $70? <em>Every price leaves a trail.</em></h1>
      <p className="lede">Gerda is a yes or no prediction market on Solana devnet. Bet devnet USDC, the Pyth oracle settles the market, winners split the pot.</p>

      <div className="steps">
        <div className="step"><div className="num">01</div><div className="t">Create the market</div><p>One question, one threshold, one close time.</p></div>
        <div className="step"><div className="num">02</div><div className="t">Bet Yes or No</div><p>Devnet USDC only. Odds move with the pot.</p></div>
        <div className="step"><div className="num">03</div><div className="t">Claim your share</div><p>Winners split the pot. Losers get nothing back.</p></div>
      </div>

      <div className="tape" aria-hidden="true"><span>{tapeText}{tapeText}</span></div>

      <div className="counters">
        <div className="counter"><div className="big">$70</div><div className="lbl">Threshold</div></div>
        <div className="counter"><div className="big">{market ? baseUnitsToUsdc(pot) : '0'}</div><div className="lbl">Pot, USDC</div></div>
        <div className="counter"><div className="big">{yesOdds}%</div><div className="lbl">Yes</div></div>
        <div className="counter"><div className="big">10m</div><div className="lbl">Settle window</div></div>
      </div>

      <section className="pricecard">
        <div className="lbl">LIVE SOL PRICE, PYTH, DEVNET</div>
        {livePrice ? (
          <>
            <div className="price">${livePrice.priceUsd.toFixed(2)}</div>
            <div className="meta">± ${livePrice.confUsd.toFixed(4)} · {livePrice.ageSeconds}s old · Fully verified · {livePrice.publishTime.toLocaleTimeString()}</div>
          </>
        ) : (
          <div className="price">Loading</div>
        )}
        <p style={{ fontFamily: 'Georgia, serif', margin: '10px 0 0' }}>First market: {FIRST_MARKET_QUESTION} Threshold $70.00, strictly above means Yes wins.</p>
      </section>

      <section className="card">
        <h2>Market</h2>
        <label>Creator address</label>
        <input value={creatorInput} onChange={(e) => setCreatorInput(e.target.value)} placeholder="creator wallet address" />
        <label>Market id</label>
        <input value={marketId} onChange={(e) => setMarketId(e.target.value)} />
        <button className="btn dark" onClick={loadMarket} disabled={!marketAddress}>Load market</button>
        {marketError && <p style={{ color: '#b3261e' }}>{marketError}</p>}
        {market && (
          <div>
            <h3 style={{ marginBottom: 4 }}>{market.question}</h3>
            <p>Status: {STATUS_LABEL[market.status] ?? 'Unknown'} · Threshold: {microUsdToUsd(market.thresholdMicroUsd)} · Closes: {new Date(Number(market.closeTs) * 1000).toLocaleString()}</p>
            <div className="oddsbar"><div className="y" style={{ width: `${yesOdds}%` }} /><div className="n" style={{ width: `${noOdds}%` }} /></div>
            <p>Pot: {baseUnitsToUsdc(pot)} USDC · Yes: {baseUnitsToUsdc(market.totalYes)} ({yesOdds}%) · No: {baseUnitsToUsdc(market.totalNo)} ({noOdds}%)</p>
            {market.status === 1 && (
              <p>Resolved: {market.winningSide === SIDE_YES ? 'Yes' : 'No'} won at {microUsdToUsd(market.resolvedPriceMicroUsd)}.</p>
            )}
            {position && (
              <p>Your position: {position.side === SIDE_YES ? 'Yes' : 'No'} {baseUnitsToUsdc(position.amountYes + position.amountNo)} USDC · {position.claimed ? 'claimed' : 'not claimed'}</p>
            )}
            <p className="mono">Market: {market.address.toBase58()} · Vault: {vaultPda(market.address)[0].toBase58()}</p>
          </div>
        )}
      </section>

      {market === null && (
        <section className="card">
          <h2>Create the first market</h2>
          <label>Question</label>
          <input value={question} onChange={(e) => setQuestion(e.target.value)} />
          <label>Closes at</label>
          <input type="datetime-local" value={closeInput} onChange={(e) => setCloseInput(e.target.value)} />
          <button
            className="btn"
            disabled={!publicKey || !!busy}
            onClick={() =>
              run('Create market', async () => {
                const tx = new Transaction().add(
                  createMarketIx(
                    publicKey!,
                    BigInt(marketId || '0'),
                    question,
                    BigInt(FIRST_MARKET_THRESHOLD_MICRO_USD),
                    BigInt(Math.floor(new Date(closeInput).getTime() / 1000)),
                  ),
                );
                return tx;
              })
            }
          >
            {busy === 'Create market' ? 'Working' : 'Create market (id 0, $70)'}
          </button>
          <p className="mono">You need devnet SOL for fees and devnet USDC from Circle faucet to bet. The market creator is stored on chain, resolution is automatic from Pyth, nobody resolves by hand.</p>
        </section>
      )}

      {market !== null && market.status === 0 && (
        <section className="card">
          <h2>Place a bet (devnet USDC)</h2>
          <div className="sidegrid">
            <button type="button" className={`side yes ${betSide === SIDE_YES ? '' : 'off'}`} onClick={() => setBetSide(SIDE_YES)}>YES · {yesOdds}%</button>
            <button type="button" className={`side no ${betSide === SIDE_NO ? '' : 'off'}`} onClick={() => setBetSide(SIDE_NO)}>NO · {noOdds}%</button>
          </div>
          <label>Amount (USDC)</label>
          <input value={betAmount} onChange={(e) => setBetAmount(e.target.value)} />
          <button
            className={`btn ${betSide === SIDE_YES ? 'green' : 'amber'}`}
            disabled={!publicKey || !!busy}
            onClick={() =>
              run('Place bet', async () => {
                const tx = new Transaction().add(
                  await placeBetIx(
                    publicKey!,
                    market.address,
                    betSide,
                    usdcToBaseUnits(betAmount),
                  ),
                );
                return tx;
              })
            }
          >
            {busy === 'Place bet' ? 'Working' : `Bet ${betSide === SIDE_YES ? 'Yes' : 'No'} ${betAmount} USDC`}
          </button>
        </section>
      )}

      {market !== null && (
        <section className="card">
          <h2>Resolve / claim</h2>
          <p>Resolve works for 10 minutes after close, using a Pyth price published in that window. If nobody resolves in time, anyone can cancel after 7 days and every bettor gets a refund.</p>
          <button className="btn" disabled={!publicKey || !!busy || !canResolve} onClick={() => run('Resolve', async () => { return new Transaction().add(resolveIx(publicKey!, market.address)); })}>Resolve with Pyth price</button>{' '}
          <button className="btn dark" disabled={!publicKey || !!busy || !canCancel} onClick={() => run('Cancel stale', async () => { return new Transaction().add(cancelStaleIx(publicKey!, market.address)); })}>Cancel stale market</button>{' '}
          <button className="btn green" disabled={!publicKey || !!busy || market.status === 0 || !position || position.claimed} onClick={() => run('Claim', async () => { return new Transaction().add(await claimIx(publicKey!, market.address)); })}>Claim winnings / refund</button>
        </section>
      )}

      {busy && <p>Working: {busy}</p>}
      {notice && <div className="notice">{notice}</div>}

      <section className="record">
        <h2>ON THE RECORD</h2>
        Program: <b>{PROGRAM_ID}</b><br />
        Network: <b>Solana devnet only</b><br />
        Devnet USDC mint: <b>{USDC_MINT}</b>, 6 decimals<br />
        SOL/USD feed id: <b>{FEED_ID}</b><br />
        Live price: <b>{livePrice ? `$${livePrice.priceUsd.toFixed(2)}` : 'loading'}</b> · Confidence limit: <b>1%</b> · Fully verified only<br />
        Settlement window: <b>10 minutes</b> · Grace period: <b>7 days</b>
      </section>

      <p className="footer">Gerda, Solana devnet only, devnet USDC only, no real funds. Resolution is automatic from the Pyth SOL/USD oracle. Repo: iamsuperfly/gerda.</p>
    </div>
  );
}
