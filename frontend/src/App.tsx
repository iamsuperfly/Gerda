import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Transaction } from '@solana/web3.js';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { WalletMultiButton } from '@solana/wallet-adapter-react-ui';
import {
  SIDE_NO,
  SIDE_YES,
  HOUSE_LAST_MIN_SECS,
  HOUSE_MAX_BET_LAST_MIN_USDC,
  HOUSE_MAX_BET_USDC,
  HOUSE_MAX_NET_LIABILITY_USDC,
  HOUSE_MAX_TOTAL_STAKES_USDC,
  HOUSE_POOL_TARGET_USDC,
  MODE_HOUSE,
  baseUnitsToUsdc,
  cashOutIx,
  claimIx,
  confirmTransactionHttps,
  connection as makeConnection,
  decodeMarket,
  decodePosition,
  decodeTokenAccountAmount,
  fetchAccountInfoWithRetry,
  housePoolPda,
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
import { cashOutFor, formatOdds, houseOdds, payoutFor } from './lib/houseOdds';
import {
  fearGreedClassName,
  fetchFearGreedCached,
  fetchGlobalMetricsCached,
  fetchTrendingCached,
  loadSentimentSamples,
  recordSentimentSample,
  seedSentimentHistory,
  shiftForWindow,
  type Sentiment,
  type SentimentSample,
} from './lib/sentiment';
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
  const [sentiment, setSentiment] = useState<Sentiment | null>(null);
  const [sentimentSamples, setSentimentSamples] = useState<SentimentSample[]>(() =>
    loadSentimentSamples(),
  );
  const livePriceRef = useRef<LivePrice | null>(null);
  const [duration, setDuration] = useState(0);
  const [market, setMarket] = useState<ReturnType<typeof decodeMarket> | null>(null);
  const [marketError, setMarketError] = useState('');
  const [position, setPosition] = useState<ReturnType<typeof decodePosition> | null>(null);
  const [poolBalance, setPoolBalance] = useState<string | null>(null);
  const [cashOutConfirm, setCashOutConfirm] = useState(false);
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
      setCashOutConfirm(false);
      if (decoded.mode === MODE_HOUSE) {
        // House pool balance, live from the chain. The pool pays the
        // winners, so bettors can see the house can pay.
        try {
          const [pool] = housePoolPda();
          const poolInfo = await fetchAccountInfoWithRetry(conn, pool, 1);
          const amount = poolInfo ? decodeTokenAccountAmount(poolInfo.data) : null;
          setPoolBalance(amount === null ? null : baseUnitsToUsdc(amount));
        } catch {
          setPoolBalance(null);
        }
      } else {
        setPoolBalance(null);
      }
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
    livePriceRef.current = livePrice;
  }, [livePrice]);

  useEffect(() => {
    // Market sentiment shift, per timeframe, not a static card.
    // Every Fear and Greed fetch records a sample with the live SOL
    // price at that moment, so the shift for the selected series is
    // now versus the market open of that series. Historical daily
    // points are seeded once a day, best effort, they can only
    // anchor the 1d window. The shift moves the frontend house
    // odds preview, weight 0.10, the on chain program does not
    // take sentiment yet, so the program is the authority.
    // Each feed has its own interval, approved 4 Dec 2026: Fear
    // and Greed every 2 hours, global metrics every 1 hour,
    // community trending every 30 minutes. Live SOL price stays
    // every 10 seconds in its own effect, untouched.
    let stop = false;
    const emptySentiment: Sentiment = { fearGreed: null, globalMetrics: null, trending: null };
    const tickFearGreed = async () => {
      try {
        const fearGreed = await fetchFearGreedCached();
        if (stop) return;
        setSentiment((prev) => ({ ...(prev ?? emptySentiment), fearGreed }));
        if (fearGreed) {
          setSentimentSamples(
            recordSentimentSample(fearGreed, livePriceRef.current?.priceUsd ?? null),
          );
        }
      } catch {
        if (!stop) setSentiment((prev) => ({ ...(prev ?? emptySentiment), fearGreed: null }));
      }
    };
    const tickGlobal = async () => {
      try {
        const globalMetrics = await fetchGlobalMetricsCached();
        if (stop) return;
        setSentiment((prev) => ({ ...(prev ?? emptySentiment), globalMetrics }));
      } catch {
        if (!stop) setSentiment((prev) => ({ ...(prev ?? emptySentiment), globalMetrics: null }));
      }
    };
    const tickTrending = async () => {
      try {
        const trending = await fetchTrendingCached();
        if (stop) return;
        setSentiment((prev) => ({ ...(prev ?? emptySentiment), trending }));
      } catch {
        if (!stop) setSentiment((prev) => ({ ...(prev ?? emptySentiment), trending: null }));
      }
    };
    tickFearGreed();
    tickGlobal();
    tickTrending();
    seedSentimentHistory()
      .then((seeded) => {
        if (!stop) setSentimentSamples(seeded);
      })
      .catch(() => {});
    const tFearGreed = setInterval(tickFearGreed, 2 * 60 * 60_000);
    const tGlobal = setInterval(tickGlobal, 60 * 60_000);
    const tTrending = setInterval(tickTrending, 30 * 60_000);
    return () => {
      stop = true;
      clearInterval(tFearGreed);
      clearInterval(tGlobal);
      clearInterval(tTrending);
    };
  }, []);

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
  const noWinner = market !== null && market.mode !== MODE_HOUSE && market.status === 1 &&
    ((market.winningSide === SIDE_YES && market.totalYes === 0n) ||
      (market.winningSide === SIDE_NO && market.totalNo === 0n));
  const yesOdds =
    market && pot > 0n ? Number((market.totalYes * 100n) / pot) : 50;
  const noOdds = 100 - yesOdds;
  const threshold = market ? Number(market.thresholdMicroUsd) / 1000000 : previewThreshold;
  const pctVsThreshold = livePrice && threshold !== null
    ? ((livePrice.priceUsd - threshold) / threshold) * 100
    : null;
  const pctText = pctVsThreshold === null
    ? null
    : `${pctVsThreshold >= 0 ? '+' : '-'}${Math.abs(pctVsThreshold).toFixed(2)}%`;
  const pctClass = pctVsThreshold === null ? '' : pctVsThreshold >= 0 ? 'pct-up' : 'pct-down';
  const displayQuestion = market ? market.question : previewQuestion;
  const timeLeft = market ? Number(market.closeTs) - nowSecs : seriesClose - nowSecs;
  // Sentiment shift for this series window. Market open is the
  // epoch aligned start of this market, close minus duration.
  const marketOpenSecs = seriesClose - series.seconds;
  const sentimentShift = shiftForWindow(
    sentimentSamples,
    marketOpenSecs * 1000,
    sentiment?.fearGreed ?? null,
    livePrice?.priceUsd ?? null,
  );
  const sentimentShiftText = (() => {
    if (sentiment?.fearGreed && sentimentShift === null) {
      return `Sentiment in this ${series.label}: ${sentiment.fearGreed.classification} ${sentiment.fearGreed.value} now. Tracking the shift from market open, no earlier reading in this browser yet.`;
    }
    if (sentimentShift === null) return null;
    const s = sentimentShift;
    const deltaWord =
      s.delta > 0 ? `up ${s.delta}` : s.delta < 0 ? `down ${Math.abs(s.delta)}` : 'unchanged';
    const fromWord =
      s.baselineKind === 'open'
        ? `from ${s.baseline.classification} ${s.baseline.fearGreedValue} at open`
        : `from ${s.baseline.classification} ${s.baseline.fearGreedValue} at first reading in this window`;
    const priceWord =
      s.priceDeltaPct === null || s.currentPriceUsd === null
        ? 'SOL price shift in the same window not tracked yet'
        : `SOL $${s.currentPriceUsd.toFixed(2)}, ${s.priceDeltaPct >= 0 ? 'up' : 'down'} ${Math.abs(s.priceDeltaPct).toFixed(2)}% in the same window`;
    return `Sentiment in this ${series.label}: ${s.currentClassification} ${s.currentValue}, ${deltaWord} ${fromWord}, ${priceWord}.`;
  })();
  // House odds, v2 preview only. Display only, settlement today is
  // still parimutuel, winners split the pot. Odds move with the live
  // price, with time left, with money flow, and with the sentiment
  // shift for this series window, see houseOdds.ts section 2.6.
  const sentimentDelta = sentimentShift !== null ? sentimentShift.delta : 0;
  const house = livePrice && threshold !== null && timeLeft > 0
    ? houseOdds({
        livePriceUsd: livePrice.priceUsd,
        thresholdUsd: threshold,
        timeLeftSecs: timeLeft,
        totalYesUsdc: market ? Number(market.totalYes) / 1000000 : 0,
        totalNoUsdc: market ? Number(market.totalNo) / 1000000 : 0,
        sentimentDelta,
      })
    : null;
  const betAmountNum = Number.parseFloat(betAmount) || 0;
  const isHouse = market !== null && market.mode === MODE_HOUSE;
  // Locked odds on the ticket, from the position the program wrote
  // at bet time. Null on parimutuel markets and old positions.
  const lockedOdds =
    position !== null && position.lockedOddsMilli > 0
      ? position.lockedOddsMilli / 1000
      : null;
  const positionStakeUsdc = position
    ? Number(position.amountYes + position.amountNo) / 1000000
    : 0;
  const positionCurrentOdds =
    house !== null && position !== null
      ? position.side === SIDE_YES
        ? house.yesOdds
        : house.noOdds
      : null;
  const cashOutValue =
    lockedOdds !== null && positionCurrentOdds !== null
      ? cashOutFor(positionStakeUsdc, lockedOdds, positionCurrentOdds)
      : null;
  const canCashOut =
    isHouse &&
    market !== null &&
    market.status === 0 &&
    timeLeft > 0 &&
    position !== null &&
    !position.claimed &&
    cashOutValue !== null &&
    cashOutValue > 0;
  const houseMaxBet =
    timeLeft < HOUSE_LAST_MIN_SECS
      ? HOUSE_MAX_BET_LAST_MIN_USDC
      : HOUSE_MAX_BET_USDC;
  const overHouseMaxBet = isHouse && betAmountNum > houseMaxBet;
  const canResolve =
    market !== null &&
    market.status === 0 &&
    nowSecs >= Number(market.closeTs) &&
    nowSecs <= Number(market.closeTs) + RESOLVE_WINDOW;
  const tapeText = livePrice
    ? `SOL $${livePrice.priceUsd.toFixed(2)}${pctText ? ` (${pctText})` : ''}  |  YES ${yesOdds}%  |  NO ${noOdds}%  |  THRESHOLD $${threshold !== null ? threshold.toFixed(2) : '?'}  |  CLOSES IN ${formatTimeLeft(timeLeft)}  |  `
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
          <>SOL <b>${livePrice.priceUsd.toFixed(2)}</b>{pctText ? <> <span className={pctClass}>{pctText}</span></> : null} via {livePrice.source}</>
        ) : (
          <>{priceError || 'loading live price'}</>
        )}
        <br />Pick a time, the market is already there. <b>{displayQuestion}</b>
      </div>

      <h1 className="hero">{displayQuestion} <em>Every price leaves a trail.</em></h1>
      <p className="lede">Gerda is a yes or no prediction market. Pick a time, bet on the outcome, the market settles on its own, {isHouse ? 'winners are paid stake x locked odds from the house pool.' : 'winners split the pot.'}</p>

      <div className="steps">
        <div className="step"><div className="num">01</div><div className="t">Pick a time</div><p>30 minutes, 1 hour, 4 hours or 1 day. The market is already there.</p></div>
        <div className="step"><div className="num">02</div><div className="t">Bet Yes or No</div><p>Odds move with the pot.</p></div>
        <div className="step"><div className="num">03</div><div className="t">Claim your share</div><p>{isHouse ? 'Winners are paid stake x locked odds from the house pool. Losers get nothing back.' : 'Winners split the pot. Losers get nothing back.'}</p></div>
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
          <div className="price">${livePrice.priceUsd.toFixed(2)}{pctText ? <span className={pctClass}> {pctText}</span> : null}</div>
        ) : (
          <div className="price">No price</div>
        )}
        <p className="meta">{livePrice ? `Source: ${livePrice.source}, updated ${livePrice.ageSeconds}s ago` : (priceError || 'Loading live price, retrying every 10 seconds.')}</p>
        {sentimentShiftText !== null && sentiment?.fearGreed && (
          <div className="sentiment-shift">
            <span className={`sent-dot ${fearGreedClassName(sentiment.fearGreed.classification)}`} />
            {sentimentShiftText}
            {sentiment.globalMetrics ? ` BTC dominance ${sentiment.globalMetrics.btcDominance.toFixed(1)}%.` : ''}
            {sentiment.trending && sentiment.trending.length > 0 ? ` Trending: ${sentiment.trending.join(', ')}.` : ''}
            <span className="sent-note"> via CoinMarketCap, market wide, not per coin. Fear and Greed is a daily index, so it usually does not move inside a {series.label} window, the SOL price shift is the live reaction. The shift moves the frontend house odds preview, the program does not take sentiment yet.</span>
          </div>
        )}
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
            {isHouse && (
              <p>House pool: {poolBalance !== null ? `${poolBalance} USDC` : 'loading from the chain'} · Max net loss for the house on this market: {HOUSE_MAX_NET_LIABILITY_USDC} USDC · Max total stakes: {HOUSE_MAX_TOTAL_STAKES_USDC} USDC</p>
            )}
            {market.status === 1 && (
              <p>Resolved: {market.winningSide === SIDE_YES ? 'Yes' : 'No'} won at {microUsdToUsd(market.resolvedPriceMicroUsd)}.</p>
            )}
            {noWinner && (
              <p>No one bet on the winning side, so everyone gets a full refund.</p>
            )}
            {position && (
              <p>Your position: {position.side === SIDE_YES ? 'Yes' : 'No'} {baseUnitsToUsdc(position.amountYes + position.amountNo)} USDC{isHouse && lockedOdds !== null ? ` · locked odds ${formatOdds(lockedOdds)} · pays ${payoutFor(positionStakeUsdc, lockedOdds).toFixed(2)} USDC if ${position.side === SIDE_YES ? 'Yes' : 'No'} wins` : ''} · {position.claimed ? 'claimed' : 'not claimed'}</p>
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
          {house && (
            <div className="house-odds">
              <div className="house-odds-title">House odds, {isHouse ? 'live' : 'v2 preview'}</div>
              <div className="house-odds-row">
                <span>Yes <b>{formatOdds(house.yesOdds)}</b></span>
                <span>No <b>{formatOdds(house.noOdds)}</b></span>
              </div>
              {betAmountNum > 0 && (
                <p>
                  {betAmountNum} USDC on {betSide === SIDE_YES ? 'Yes' : 'No'} at {formatOdds(betSide === SIDE_YES ? house.yesOdds : house.noOdds)} pays {payoutFor(betAmountNum, betSide === SIDE_YES ? house.yesOdds : house.noOdds).toFixed(2)} USDC if {betSide === SIDE_YES ? 'Yes' : 'No'} wins.
                </p>
              )}
              {isHouse ? (
                <p>Odds are locked at bet time. Winners are paid stake x locked odds from the house pool.</p>
              ) : (
                <p>Odds are locked at bet time in v2. Settlement today is still parimutuel, winners split the pot.</p>
              )}
              {sentimentDelta !== 0 && (
                <p>Odds move with sentiment: {sentimentDelta > 0 ? 'up' : 'down'} {Math.abs(sentimentDelta)} in this {series.label}.</p>
              )}
            </div>
          )}
          {isHouse && (
            <p>Losing stakes stay in the house pool and fund future payouts. Max bet {HOUSE_MAX_BET_USDC} USDC, {HOUSE_MAX_BET_LAST_MIN_USDC} USDC in the last {HOUSE_LAST_MIN_SECS} seconds before close. A {HOUSE_MAX_BET_USDC} USDC bet at 50.00x pays 250 USDC gross, so the {HOUSE_MAX_NET_LIABILITY_USDC} USDC liability cap per market is what limits big payouts, not the odds cap. The house pool target is {HOUSE_POOL_TARGET_USDC} USDC.</p>
          )}
          <label>Amount (USDC)</label>
          <input value={betAmount} onChange={(e) => setBetAmount(e.target.value)} />
          {overHouseMaxBet && (
            <p>Max bet is {houseMaxBet} USDC right now{timeLeft < HOUSE_LAST_MIN_SECS ? ', last minute before close' : ''}.</p>
          )}
          <button
            className={`btn ${betSide === SIDE_YES ? 'green' : 'amber'}`}
            disabled={!publicKey || !!busy || overHouseMaxBet}
            onClick={() =>
              run('Place bet', async () => {
                const tx = new Transaction().add(
                  await placeBetIx(
                    publicKey!,
                    market.address,
                    betSide,
                    usdcToBaseUnits(betAmount),
                    market.mode,
                  ),
                );
                return tx;
              })
            }
          >
            {busy === 'Place bet' ? 'Working' : `Bet ${betSide === SIDE_YES ? 'Yes' : 'No'} ${betAmount} USDC${isHouse && house ? ` at ${formatOdds(betSide === SIDE_YES ? house.yesOdds : house.noOdds)}` : ''}`}
          </button>
        </section>
      )}

      {canCashOut && (
        <section className="card" id="cashout">
          <h2>Cash out</h2>
          <p>Your {position!.side === SIDE_YES ? 'Yes' : 'No'} bet of {positionStakeUsdc.toFixed(2)} USDC at {lockedOdds !== null ? formatOdds(lockedOdds) : ''} is worth {cashOutValue !== null ? `${cashOutValue.toFixed(2)} USDC` : ''} right now. The house buys it back at the current odds with a 5 percent discount. Cashing out pays from the house pool and closes your position, you cannot claim later.</p>
          {!cashOutConfirm ? (
            <button className="btn" disabled={!publicKey || !!busy} onClick={() => setCashOutConfirm(true)}>
              Cash out for {cashOutValue !== null ? `${cashOutValue.toFixed(2)} USDC` : ''}
            </button>
          ) : (
            <div>
              <p>Confirm cash out for {cashOutValue !== null ? `${cashOutValue.toFixed(2)} USDC` : ''}? This closes your position for good.</p>
              <button
                className="btn amber"
                disabled={!publicKey || !!busy}
                onClick={() =>
                  run('Cash out', async () => {
                    const tx = new Transaction().add(
                      await cashOutIx(publicKey!, market.address),
                    );
                    return tx;
                  })
                }
              >
                {busy === 'Cash out' ? 'Working' : 'Yes, cash out now'}
              </button>{' '}
              <button className="btn" type="button" disabled={!!busy} onClick={() => setCashOutConfirm(false)}>Keep my bet</button>
            </div>
          )}
        </section>
      )}

      {market !== null && (
        <section className="card">
          <h2>Resolve / claim</h2>
          <p>When the market closes, anyone can settle it, then winners claim {isHouse ? 'stake x locked odds from the house pool' : 'their share'}.{noWinner ? ' No one bet on the winning side, so every bettor claims a full refund.' : ''}</p>
          <button className="btn" disabled={!publicKey || !!busy || !canResolve} onClick={resolveMarket}>Resolve</button>{' '}
          <button className="btn green" disabled={!publicKey || !!busy || market.status === 0 || !position || position.claimed} onClick={() => run('Claim', async () => { return new Transaction().add(await claimIx(publicKey!, market.address, market.mode)); })}>{noWinner ? 'Claim refund' : 'Claim winnings'}</button>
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
          <p className="footer-note">Pick a time. Bet Yes or No. {isHouse ? 'Winners are paid stake x locked odds from the house pool.' : 'Winners split the pot.'} No real money is involved.</p>
        </div>
        <div className="footer-giant" aria-hidden="true">GERDA</div>
        <p className="footer-powered">Powered by <a href="https://www.helius.dev" target="_blank" rel="noopener">Helius</a> · <a href="https://pyth.network" target="_blank" rel="noopener">Pyth</a> · <a href="https://solana.com" target="_blank" rel="noopener">Solana</a></p>
      </footer>
    </div>
  );
}
