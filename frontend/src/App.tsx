import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Transaction } from '@solana/web3.js';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { WalletMultiButton } from '@solana/wallet-adapter-react-ui';
import {
  SIDE_NO,
  SIDE_YES,
  baseUnitsToUsdc,
  claimIx,
  confirmTransactionHttps,
  connection as makeConnection,
  decodeMarket,
  decodePosition,
  fetchAccountInfoWithRetry,
  marketPda,
  microUsdToUsd,
  placeBetIx,
  positionPda,
  resolveIx,
  usdcToBaseUnits,
  waitForFreshPythPrice,
} from './lib/solana';
import {
  KEEPER_CREATOR,
  SERIES,
  closeTsFor,
  marketIdFor,
  questionFor,
  roundThresholdUsd,
} from './lib/recurring';
import { fetchLiveSolPrice, type LivePrice } from './lib/pyth';
import { GERDA_LOGO_DATA_URI } from './lib/logo';

const STATUS_LABEL = ['Open', 'Resolved', 'Cancelled'];
const RESOLVE_WINDOW = 600;

function formatTimeLeft(secs: number): string {
  if (secs <= 0) return 'Closed';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export default function App() {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const [livePrice, setLivePrice] = useState<LivePrice | null>(null);
  const [priceError, setPriceError] = useState('');
  const [duration, setDuration] = useState(0);
  const [market, setMarket] = useState<ReturnType<typeof decodeMarket> | null>(null);
  const [marketError, setMarketError] = useState('');
  const [position, setPosition] = useState<ReturnType<typeof decodePosition> | null>(null);
  const [betSide, setBetSide] = useState<number>(SIDE_YES);
  const [betAmount, setBetAmount] = useState('5');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [nowSecs, setNowSecs] = useState(Math.floor(Date.now() / 1000));
  const loadInFlight = useRef(false);

  const series = SERIES[duration];
  const seriesClose = closeTsFor(series, nowSecs);
  const previewThreshold = livePrice ? roundThresholdUsd(livePrice.priceUsd) : null;
  const previewQuestion = previewThreshold !== null
    ? questionFor(series, previewThreshold)
    : `Will SOL close above the live price in ${series.label}?`;

  // marketId is a bigint that only changes when the epoch
  // rolls, so the market address below is stable for the whole epoch.
  // Before this, the address was rebuilt every second from nowSecs,
  // which rebuilt loadMarket every second, which fired a fresh RPC
  // read every second and flooded the public RPC into rate limiting.
  const marketId = marketIdFor(series, nowSecs);
  const marketAddress = useMemo(() => {
    try {
      return marketPda(KEEPER_CREATOR, marketId)[0];
    } catch {
      return null;
    }
  }, [marketId]);

  const loadMarket = useCallback(async () => {
    if (!marketAddress) return;
    if (loadInFlight.current) return;
    loadInFlight.current = true;
    const conn = makeConnection();
    try {
      let info: { data: Uint8Array } | null;
      try {
        info = await fetchAccountInfoWithRetry(conn, marketAddress);
      } catch (e) {
        const reason = e instanceof Error ? e.message : 'unknown error';
        console.error('[Gerda] market load failed', marketAddress.toBase58(), reason);
        setMarket(null);
        setMarketError(`Could not load this market from the chain (${reason}), retrying.`);
        return;
      }
      if (!info) {
        setMarket(null);
        setMarketError('This market is not open yet. It opens automatically, pick another time or wait a moment.');
        return;
      }
      let decoded: ReturnType<typeof decodeMarket>;
      try {
        decoded = decodeMarket(marketAddress, info.data);
      } catch (e) {
        const reason = e instanceof Error ? e.message : 'unknown error';
        console.error('[Gerda] market decode failed', marketAddress.toBase58(), reason);
        setMarket(null);
        setMarketError(`Could not read this market from the chain (${reason}), retrying.`);
        return;
      }
      setMarketError('');
      setMarket(decoded);
      if (publicKey) {
        try {
          const [pos] = positionPda(marketAddress, publicKey);
          const posInfo = await fetchAccountInfoWithRetry(conn, pos, 1);
          setPosition(posInfo ? decodePosition(posInfo.data) : null);
        } catch {
          setPosition(null);
        }
      }
    } finally {
      loadInFlight.current = false;
    }
  }, [marketAddress, publicKey]);

  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const price = await fetchLiveSolPrice(connection);
        if (stop) return;
        if (price) {
          setLivePrice(price);
          setPriceError('');
        } else {
          setPriceError('Live price is unavailable right now, retrying.');
        }
      } catch {
        if (!stop) setPriceError('Live price is unavailable right now, retrying.');
      }
    };
    tick();
    const t = setInterval(tick, 10_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [connection]);

  useEffect(() => {
    const t = setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    loadMarket();
    const t = setInterval(loadMarket, 10_000);
    return () => clearInterval(t);
  }, [loadMarket]);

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
      await confirmTransactionHttps(connection, sig);
      setNotice(`${label} confirmed.`);
      await loadMarket();
    } catch {
      setNotice(`${label} failed, try again.`);
    } finally {
      setBusy('');
    }
  }

  async function resolveMarket() {
    if (!publicKey || !market) {
      setNotice('Connect a wallet first.');
      return;
    }
    setBusy('Resolve');
    setNotice('Waiting for the closing price, this can take up to a minute.');
    try {
      const fresh = await waitForFreshPythPrice(
        connection,
        Number(market.closeTs),
        (attempt) => {
          if (attempt % 6 === 0) {
            setNotice('Waiting for the closing price, this can take up to a minute.');
          }
        },
      );
      if (!fresh) {
        setNotice('Closing price is not ready yet, try again in a moment.');
        return;
      }
      setNotice('Closing price is ready, settling the market.');
      const tx = new Transaction().add(resolveIx(publicKey, market.address));
      const sig = await sendTransaction(tx, connection);
      await confirmTransactionHttps(connection, sig);
      setNotice('Resolve confirmed.');
      await loadMarket();
    } catch {
      setNotice('Resolve failed, try again.');
    } finally {
      setBusy('');
    }
  }

  const pot = market ? market.totalYes + market.totalNo : 0n;
  const yesOdds =
    market && pot > 0n ? Number((market.totalYes * 100n) / pot) : 50;
  const noOdds = 100 - yesOdds;
  const threshold = market ? Number(market.thresholdMicroUsd) / 1000000 : previewThreshold;
  const displayQuestion = market ? market.question : previewQuestion;
  const timeLeft = market ? Number(market.closeTs) - nowSecs : seriesClose - nowSecs;
  const canResolve =
    market !== null &&
    market.status === 0 &&
    nowSecs >= Number(market.closeTs) &&
    nowSecs <= Number(market.closeTs) + RESOLVE_WINDOW;
  const tapeText = livePrice
    ? `SOL $${livePrice.priceUsd.toFixed(2)}  |  YES ${yesOdds}%  |  NO ${noOdds}%  |  THRESHOLD $${threshold !== null ? threshold.toFixed(2) : '?'}  |  CLOSES IN ${formatTimeLeft(timeLeft)}  |  `
    : `${priceError || 'LOADING LIVE SOL PRICE'}  |  `;

  return (
    <div className="page">
      <header className="topbar">
        <div className="logo">GERDA<small>SOLANA PREDICTION MARKET</small></div>
        <div className="walletbtn"><WalletMultiButton /></div>
      </header>

      <div className="evidence">
        <span className="dot" />LIVE{' '}
        {livePrice ? (
          <>SOL <b>${livePrice.priceUsd.toFixed(2)}</b> via {livePrice.source}</>
        ) : (
          <>{priceError || 'loading live price'}</>
        )}
        <br />Pick a time, the market is already there. <b>{displayQuestion}</b>
      </div>

      <h1 className="hero">{displayQuestion} <em>Every price leaves a trail.</em></h1>
      <p className="lede">Gerda is a yes or no prediction market. Pick a time, bet on the outcome, the market settles on its own, winners split the pot.</p>

      <div className="steps">
        <div className="step"><div className="num">01</div><div className="t">Pick a time</div><p>30 minutes, 1 hour, 4 hours or 1 day. The market is already there.</p></div>
        <div className="step"><div className="num">02</div><div className="t">Bet Yes or No</div><p>Odds move with the pot.</p></div>
        <div className="step"><div className="num">03</div><div className="t">Claim your share</div><p>Winners split the pot. Losers get nothing back.</p></div>
      </div>

      <div className="tape" aria-hidden="true"><span>{tapeText}{tapeText}</span></div>

      <div className="desktop-grid">
      <div className="col-main">
      <section className="card" id="pick">
        <h2>Pick a time</h2>
        <div className="sidegrid">
          {SERIES.map((s, i) => (
            <button
              key={s.label}
              type="button"
              className={`side ${i === duration ? 'yes' : 'off'}`}
              onClick={() => setDuration(i)}
            >
              {s.label}
            </button>
          ))}
        </div>
        <p>Next {series.label} market closes {new Date(seriesClose * 1000).toLocaleTimeString()}{previewThreshold !== null ? `, threshold $${previewThreshold.toFixed(2)} at the live price now` : ', threshold set from the live price when it loads'}.</p>
      </section>

      <div className="counters">
        <div className="counter"><div className="big">{threshold !== null ? `$${threshold.toFixed(2)}` : '...'}</div><div className="lbl">Threshold</div></div>
        <div className="counter"><div className="big">{market ? baseUnitsToUsdc(pot) : '0'}</div><div className="lbl">Pot, USDC</div></div>
        <div className="counter"><div className="big">{yesOdds}%</div><div className="lbl">Yes</div></div>
        <div className="counter"><div className="big">{formatTimeLeft(timeLeft)}</div><div className="lbl">Time left</div></div>
      </div>

      <section className="pricecard">
        <div className="lbl">LIVE SOL PRICE</div>
        {livePrice ? (
          <div className="price">${livePrice.priceUsd.toFixed(2)}</div>
        ) : (
          <div className="price">No price</div>
        )}
        <p className="meta">{livePrice ? `Source: ${livePrice.source}, updated ${livePrice.ageSeconds}s ago` : (priceError || 'Loading live price, retrying every 10 seconds.')}</p>
        <p style={{ fontFamily: 'Georgia, serif', margin: '10px 0 0' }}>{displayQuestion}{threshold !== null ? ` Threshold $${threshold.toFixed(2)}, strictly above means Yes wins.` : ''}</p>
      </section>
      </div>
      <div className="col-side">
      <section className="card" id="market">
        <h2>Market, {series.label}</h2>
        {!market && (
          <div>
            <h3 style={{ marginBottom: 4 }}>{previewQuestion}</h3>
            <p>Threshold: {previewThreshold !== null ? `$${previewThreshold}` : 'set from the live price when it loads'} · Closes: {new Date(seriesClose * 1000).toLocaleString()}</p>
            <div className="oddsbar"><div className="y" style={{ width: '50%' }} /><div className="n" style={{ width: '50%' }} /></div>
            <p>Pot: 0 USDC · Yes: 0 (50%) · No: 0 (50%)</p>
            <p>{marketError || 'Showing the live preview. The market details from the chain will replace this as soon as they load.'}</p>
            {marketError && (
              <button className="btn" type="button" onClick={() => loadMarket()}>Retry now</button>
            )}
          </div>
        )}
        {!publicKey && market && <p>Connect a wallet to bet on this market.</p>}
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
          </div>
        )}
      </section>

      {market !== null && market.status === 0 && (
        <section className="card" id="bet">
          <h2>Place a bet</h2>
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
          <p>When the market closes, anyone can settle it, then winners claim their share.</p>
          <button className="btn" disabled={!publicKey || !!busy || !canResolve} onClick={resolveMarket}>Resolve</button>{' '}
          <button className="btn green" disabled={!publicKey || !!busy || market.status === 0 || !position || position.claimed} onClick={() => run('Claim', async () => { return new Transaction().add(await claimIx(publicKey!, market.address)); })}>Claim winnings</button>
        </section>
      )}

      </div>
      </div>
      {busy && <p>Working: {busy}</p>}
      {notice && <div className="notice">{notice}</div>}

      <footer>
        <div className="footer-inner">
          <div className="footer-top">
            <div className="footer-signature">
              <img src={GERDA_LOGO_DATA_URI} alt="Gerda logo" width="28" height="28" />
              <a className="footer-brand" href="#pick">GERDA</a>
              <span>Built by <a href="https://x.com/iamsuperflly" target="_blank" rel="noopener">Superfly</a>.</span>
            </div>
            <nav aria-label="Footer navigation"><a href="#pick">Pick a time</a><a href="#market">Market</a><a href="#bet">Bet</a></nav>
          </div>
          <p className="footer-note">Pick a time. Bet Yes or No. Winners split the pot. No real money is involved.</p>
        </div>
        <div className="footer-giant" aria-hidden="true">GERDA</div>
      </footer>
    </div>
  );
}
