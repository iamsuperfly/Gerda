import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PublicKey, Transaction } from '@solana/web3.js';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { WalletMultiButton } from '@solana/wallet-adapter-react-ui';
import {
  SIDE_NO,
  SIDE_YES,
  HOUSE_LAST_MIN_SECS,
  HOUSE_MAX_BET_LAST_MIN_USDC,
  HOUSE_MAX_BET_USDC,
  MODE_HOUSE,
  baseUnitsToUsdc,
  cashOutIx,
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
import { cashOutFor, formatOdds, houseOdds, payoutFor } from './lib/houseOdds';
import {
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
import {
  fetchMyBets,
  recordBet,
  refreshMarket as refreshMarketInSupabase,
  signAuth,
  type BetAuth,
  type BetInput,
  type BetRow,
} from './lib/mybets';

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
  const { publicKey, sendTransaction, signMessage } = useWallet();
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
  // My bets, from Supabase through /api/bets, full history, no
  // row limit, newest first. The old stopgap only ever loaded the
  // last 3 markets from the chain, so a bet vanished from the page
  // once the epoch rolled over and its Claim button went dead.
  // Each entry keeps its saved row plus the live market and
  // position from the chain, so Settle and Claim still work per
  // entry. When Supabase has no rows for a wallet yet, the page
  // backfills the last 10 markets from the chain and saves them.
  const [myBets, setMyBets] = useState<
    { row: BetRow; market: ReturnType<typeof decodeMarket>; position: ReturnType<typeof decodePosition> }[]
  >([]);
  const myBetsInFlight = useRef(false);
  const authRef = useRef<BetAuth | null>(null);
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
        setMarketError('This market opens soon, pick another time or wait a moment.');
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

  // Sign once per session, reuse the signature while it is fresh.
  // The server only accepts a signature up to 10 minutes old.
  const getAuth = useCallback(async (): Promise<BetAuth | null> => {
    if (!publicKey) return null;
    const nowSecs = Math.floor(Date.now() / 1000);
    if (authRef.current) {
      const signedAt = Number(authRef.current.message.split('\n')[2]?.replace('Time: ', ''));
      if (Number.isFinite(signedAt) && nowSecs - signedAt < 540) return authRef.current;
    }
    const auth = await signAuth(publicKey, signMessage);
    if (auth) authRef.current = auth;
    return auth;
  }, [publicKey, signMessage]);

  // Load My bets from Supabase, then enrich each saved row with
  // the live market and position from the chain, so the Settle and
  // Claim buttons know the real status. Rows that are already
  // settled and claimed need no chain read, the saved row is
  // enough. If Supabase has nothing for this wallet, backfill the
  // last 10 markets in this series from the chain and save the
  // bets found there, so the first load is not empty.
  const loadMyBets = useCallback(async () => {
    if (!publicKey) {
      setMyBets([]);
      return;
    }
    if (myBetsInFlight.current) return;
    myBetsInFlight.current = true;
    const conn = makeConnection();
    try {
      const auth = await getAuth();
      let rows: BetRow[] | null = auth ? await fetchMyBets(auth) : null;
      if (rows !== null && rows.length === 0) {
        // Backfill: last 10 markets in this series, save what we find.
        for (let offset = 1; offset <= 10; offset += 1) {
          const prevId = marketId - BigInt(offset);
          let addr;
          try {
            [addr] = marketPda(KEEPER_CREATOR, prevId);
          } catch {
            continue;
          }
          let info;
          try {
            info = await fetchAccountInfoWithRetry(conn, addr, 1);
          } catch {
            continue;
          }
          if (!info) continue;
          let decoded;
          try {
            decoded = decodeMarket(addr, info.data);
          } catch {
            continue;
          }
          let posInfo;
          let posAddr;
          try {
            [posAddr] = positionPda(addr, publicKey);
            posInfo = await fetchAccountInfoWithRetry(conn, posAddr, 1);
          } catch {
            continue;
          }
          if (!posInfo) continue;
          const pos = decodePosition(posInfo.data);
          if (pos.amountYes + pos.amountNo === 0n) continue;
          if (auth) {
            const bet: BetInput = {
              market_address: addr.toBase58(),
              market_id: Number(prevId),
              series: series.label,
              mode: decoded.mode,
              side: pos.side,
              stake_usdc: Number(pos.amountYes + pos.amountNo) / 1000000,
              locked_odds_milli: pos.lockedOddsMilli > 0 ? pos.lockedOddsMilli : null,
              threshold_usd: Number(decoded.thresholdMicroUsd) / 1000000,
              close_ts: Number(decoded.closeTs),
            };
            await recordBet(auth, bet, undefined, posAddr.toBase58());
          }
        }
        if (auth) rows = await fetchMyBets(auth);
      }
      if (rows === null) {
        // Supabase is not reachable, or this wallet cannot sign.
        // Fall back to the chain, last 10 markets in this series.
        const found: { row: BetRow; market: ReturnType<typeof decodeMarket>; position: ReturnType<typeof decodePosition> }[] = [];
        for (let offset = 1; offset <= 10; offset += 1) {
          const prevId = marketId - BigInt(offset);
          let addr;
          try {
            [addr] = marketPda(KEEPER_CREATOR, prevId);
          } catch {
            continue;
          }
          let info;
          try {
            info = await fetchAccountInfoWithRetry(conn, addr, 1);
          } catch {
            continue;
          }
          if (!info) continue;
          let decoded;
          try {
            decoded = decodeMarket(addr, info.data);
          } catch {
            continue;
          }
          let posInfo;
          try {
            const [pos] = positionPda(addr, publicKey);
            posInfo = await fetchAccountInfoWithRetry(conn, pos, 1);
          } catch {
            continue;
          }
          if (!posInfo) continue;
          const pos = decodePosition(posInfo.data);
          if (pos.amountYes + pos.amountNo === 0n) continue;
          const stake = Number(pos.amountYes + pos.amountNo) / 1000000;
          found.push({
            row: {
              id: `chain-${addr.toBase58()}`,
              wallet_address: publicKey.toBase58(),
              market_address: addr.toBase58(),
              market_id: Number(prevId),
              series: series.label,
              mode: decoded.mode,
              side: pos.side,
              stake_usdc: stake,
              locked_odds_milli: pos.lockedOddsMilli > 0 ? pos.lockedOddsMilli : null,
              threshold_usd: Number(decoded.thresholdMicroUsd) / 1000000,
              close_ts: Number(decoded.closeTs),
              status: decoded.status === 1
                ? (decoded.winningSide === pos.side ? 'won' : 'lost')
                : decoded.status === 2 ? 'cancelled' : 'open',
              payout_usdc: null,
              claimed: pos.claimed,
              created_at: new Date(Number(decoded.closeTs) * 1000).toISOString(),
              updated_at: new Date(Number(decoded.closeTs) * 1000).toISOString(),
            },
            market: decoded,
            position: pos,
          });
        }
        setMyBets(found);
        return;
      }
      // Enrich every saved row with the live market and position.
      // Settled and claimed rows need no chain read.
      const enriched: { row: BetRow; market: ReturnType<typeof decodeMarket>; position: ReturnType<typeof decodePosition> }[] = [];
      for (const row of rows) {
        const addr = new PublicKey(row.market_address);
        let decoded: ReturnType<typeof decodeMarket> | null = null;
        let pos: ReturnType<typeof decodePosition> | null = null;
        try {
          const info = await fetchAccountInfoWithRetry(conn, addr, 1);
          if (info) decoded = decodeMarket(addr, info.data);
        } catch {
          decoded = null;
        }
        try {
          const [posAddr] = positionPda(addr, publicKey);
          const posInfo = await fetchAccountInfoWithRetry(conn, posAddr, 1);
          if (posInfo) pos = decodePosition(posInfo.data);
        } catch {
          pos = null;
        }
        if (!decoded || !pos) {
          // The chain read failed for this bet. Show the saved
          // row anyway, with the saved result, rather than
          // dropping the bet from the list. Settle and Claim
          // still work from the saved address and mode.
          const stubMarket = {
            address: addr,
            creator: KEEPER_CREATOR,
            question: `Will SOL close above $${row.threshold_usd.toFixed(2)} in ${row.series}?`,
            thresholdMicroUsd: BigInt(Math.round(row.threshold_usd * 1000000)),
            closeTs: BigInt(row.close_ts),
            settleDeadline: BigInt(row.close_ts + 600),
            graceDeadline: BigInt(row.close_ts + 7 * 24 * 3600),
            totalYes: 0n,
            totalNo: 0n,
            status: row.status === 'open' ? 0 : row.status === 'cancelled' ? 2 : 1,
            winningSide: row.status === 'won' ? row.side : row.side === SIDE_YES ? SIDE_NO : SIDE_YES,
            resolvedPriceMicroUsd: BigInt(Math.round(row.threshold_usd * 1000000)),
            resolvedAt: BigInt(row.close_ts),
            mode: row.mode,
            yesLiability: 0n,
            noLiability: 0n,
          };
          const stakeBase = BigInt(Math.round(row.stake_usdc * 1000000));
          const stubPosition = {
            market: addr,
            bettor: publicKey,
            side: row.side,
            claimed: row.claimed,
            amountYes: row.side === SIDE_YES ? stakeBase : 0n,
            amountNo: row.side === SIDE_NO ? stakeBase : 0n,
            lockedOddsMilli: row.locked_odds_milli ?? 0,
          };
          enriched.push({ row, market: stubMarket, position: stubPosition });
          continue;
        }
        enriched.push({ row, market: decoded, position: pos });
      }
      setMyBets(enriched);
    } finally {
      myBetsInFlight.current = false;
    }
  }, [getAuth, marketId, publicKey, series.label]);

  useEffect(() => {
    loadMarket();
    const t = setInterval(loadMarket, 10_000);
    return () => clearInterval(t);
  }, [loadMarket]);

  useEffect(() => {
    loadMyBets();
    const t = setInterval(loadMyBets, 30_000);
    return () => clearInterval(t);
  }, [loadMyBets]);

  // Save a bet that just landed, so My bets can show it from
  // Supabase next time, with no chain scan. The odds are read
  // back from the position the program wrote, not from the
  // preview, so the saved odds are the locked odds.
  async function recordJustPlacedBet(sig: string): Promise<void> {
    if (!publicKey || !market) return;
    const auth = await getAuth();
    if (!auth) return;
    try {
      const conn = makeConnection();
      const [posAddr] = positionPda(market.address, publicKey);
      const posInfo = await fetchAccountInfoWithRetry(conn, posAddr, 1);
      const pos = posInfo ? decodePosition(posInfo.data) : null;
      const bet: BetInput = {
        market_address: market.address.toBase58(),
        market_id: Number(marketId),
        series: series.label,
        mode: market.mode,
        side: betSide,
        stake_usdc: betAmountNum,
        locked_odds_milli: pos && pos.lockedOddsMilli > 0 ? pos.lockedOddsMilli : null,
        threshold_usd: Number(market.thresholdMicroUsd) / 1000000,
        close_ts: Number(market.closeTs),
      };
      await recordBet(auth, bet, sig, posAddr.toBase58());
    } catch {
      // Saving the bet is best effort. The bet is on chain, and
      // the backfill will save it on the next load if this fails.
    }
  }

  // After a claim lands, tell the server to read the market and
  // the position from the chain and update the saved bet.
  async function refreshSavedBet(targetMarket: ReturnType<typeof decodeMarket>): Promise<void> {
    if (!publicKey) return;
    const auth = await getAuth();
    if (!auth) return;
    try {
      const [posAddr] = positionPda(targetMarket.address, publicKey);
      await refreshMarketInSupabase(auth, targetMarket.address.toBase58(), posAddr.toBase58());
    } catch {
      // Best effort, the next load will refresh it anyway.
    }
  }

  async function run(
    label: string,
    build: () => Promise<Transaction>,
    targetMarket?: ReturnType<typeof decodeMarket>,
  ) {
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
      if (label === 'Place bet') await recordJustPlacedBet(sig);
      if (label === 'Claim' && targetMarket) await refreshSavedBet(targetMarket);
      if (label === 'Claim' && !targetMarket && market) await refreshSavedBet(market);
      await loadMarket();
      await loadMyBets();
    } catch {
      setNotice(`${label} failed, try again.`);
    } finally {
      setBusy('');
    }
  }

  // Settle a market: the current one by default, or a past one from
  // My bets when the caller passes it. The keeper usually settles a
  // market within a minute of close, so this is the backup when it
  // has not run yet.
  async function resolveMarket(target?: ReturnType<typeof decodeMarket>) {
    const targetMarket = target ?? market;
    if (!publicKey || !targetMarket) {
      setNotice('Connect a wallet first.');
      return;
    }
    setBusy('Settle');
    setNotice('Waiting for the closing price, this can take up to a minute.');
    try {
      const fresh = await waitForFreshPythPrice(
        connection,
        Number(targetMarket.closeTs),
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
      const tx = new Transaction().add(resolveIx(publicKey, targetMarket.address));
      const sig = await sendTransaction(tx, connection);
      await confirmTransactionHttps(connection, sig);
      setNotice('Settle confirmed.');
      await refreshSavedBet(targetMarket);
      await loadMarket();
      await loadMyBets();
    } catch {
      setNotice('Settle failed, try again.');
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
  // House odds, v2, live. Winners are paid their stake times the
  // odds they bet at. Odds move with the live price, with time left,
  // with money flow, and with the sentiment shift for this series
  // window, see houseOdds.ts section 2.6.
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
  // Odds on the ticket, from the position the program wrote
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
  // Claim only pays a winner, or a refund when no one bet on the
  // winning side. A lost bet claims nothing, so its Claim button
  // stays disabled and never sends a claim transaction.
  const wonCurrent =
    market !== null && market.status === 1 && position !== null &&
    position.side === market.winningSide;
  const canClaim =
    market !== null && market.status === 1 && position !== null &&
    !position.claimed && (wonCurrent || noWinner);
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
      <p className="lede">Gerda is a yes or no prediction market. Pick a time, bet on the outcome, Gerda settles the market when it closes, winners are paid their stake times the odds they bet at.</p>

      <div className="steps">
        <div className="step"><div className="num">01</div><div className="t">Pick a time</div><p>30 minutes, 1 hour, 4 hours or 1 day. The market is already there.</p></div>
        <div className="step"><div className="num">02</div><div className="t">Bet Yes or No</div><p>Odds move with price, time, money flow and sentiment.</p></div>
        <div className="step"><div className="num">03</div><div className="t">Claim your share</div><p>Winners are paid their stake times the odds they bet at. Losers get nothing back.</p></div>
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
        <div className="counter"><div className="big">{market ? baseUnitsToUsdc(pot) : '0'}</div><div className="lbl">Total stakes, USDC</div></div>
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
            <p>Total stakes: 0 USDC · Yes: 0 (50%) · No: 0 (50%)</p>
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
            <p>Total stakes: {baseUnitsToUsdc(pot)} USDC · Yes: {baseUnitsToUsdc(market.totalYes)} ({yesOdds}%) · No: {baseUnitsToUsdc(market.totalNo)} ({noOdds}%)</p>
            {market.status === 1 && (
              <p>Resolved: {market.winningSide === SIDE_YES ? 'Yes' : 'No'} won at {microUsdToUsd(market.resolvedPriceMicroUsd)}.</p>
            )}
            {noWinner && (
              <p>No one bet on the winning side, so everyone gets a full refund.</p>
            )}
            {position && (
              <p>Your bet: {position.side === SIDE_YES ? 'Yes' : 'No'} {baseUnitsToUsdc(position.amountYes + position.amountNo)} USDC{isHouse && lockedOdds !== null ? ` at ${formatOdds(lockedOdds)}, pays ${payoutFor(positionStakeUsdc, lockedOdds).toFixed(2)} USDC if ${position.side === SIDE_YES ? 'Yes' : 'No'} wins` : ''}{position.claimed ? ' · Claimed' : ''}</p>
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
              <p>Your odds are set when you bet. Winners are paid their stake times the odds they bet at.</p>
            </div>
          )}
          {isHouse && (
            <p>Max bet {HOUSE_MAX_BET_USDC} USDC, {HOUSE_MAX_BET_LAST_MIN_USDC} USDC in the last {HOUSE_LAST_MIN_SECS} seconds before close.</p>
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
          <p>Your {position!.side === SIDE_YES ? 'Yes' : 'No'} bet of {positionStakeUsdc.toFixed(2)} USDC at {lockedOdds !== null ? formatOdds(lockedOdds) : ''} is worth {cashOutValue !== null ? `${cashOutValue.toFixed(2)} USDC` : ''} now. Cash out now to take {cashOutValue !== null ? `${cashOutValue.toFixed(2)} USDC` : ''}, and that is it, you cannot claim later.</p>
          {!cashOutConfirm ? (
            <button className="btn" disabled={!publicKey || !!busy} onClick={() => setCashOutConfirm(true)}>
              Cash out for {cashOutValue !== null ? `${cashOutValue.toFixed(2)} USDC` : ''}
            </button>
          ) : (
            <div>
              <p>Confirm cash out for {cashOutValue !== null ? `${cashOutValue.toFixed(2)} USDC` : ''}? Cash out now and that is it, you cannot claim later.</p>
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
          <h2>Settle and claim</h2>
          <p>When the market closes, Gerda settles it, then winners can claim their winnings.{noWinner ? ' No one bet on the winning side, so every bettor claims a full refund.' : ''}</p>
          <button className="btn" disabled={!publicKey || !!busy || !canResolve} onClick={() => resolveMarket()}>Settle</button>{' '}
          <button className="btn green" disabled={!publicKey || !!busy || !canClaim} onClick={() => { if (!canClaim) return; run('Claim', async () => { return new Transaction().add(await claimIx(publicKey!, market.address, market.mode)); }, market); }}>{noWinner ? 'Claim refund' : 'Claim winnings'}</button>
        </section>
      )}

      {publicKey && myBets.length > 0 && (
        <section className="card" id="mybets">
          <h2>My bets</h2>
          <p>All your bets, newest first. Claim your winnings here, even after the next market has started.</p>
          {myBets.map(({ row, market: prev, position: prevPos }) => {
            const prevStake = Number(prevPos.amountYes + prevPos.amountNo) / 1000000;
            const prevOdds = prevPos.lockedOddsMilli > 0 ? prevPos.lockedOddsMilli / 1000 : null;
            const prevWon = prev.status === 1 && prev.winningSide === prevPos.side;
            const prevNoWinner = prev.mode !== MODE_HOUSE && prev.status === 1 &&
              ((prev.winningSide === SIDE_YES && prev.totalYes === 0n) ||
                (prev.winningSide === SIDE_NO && prev.totalNo === 0n));
            const prevPayout = row.payout_usdc !== null
              ? row.payout_usdc
              : prevWon && prevOdds !== null ? payoutFor(prevStake, prevOdds) : null;
            const prevCanSettle = prev.status === 0 && nowSecs >= Number(prev.closeTs) &&
              nowSecs <= Number(prev.closeTs) + RESOLVE_WINDOW;
            // Claim only pays a winner, or a refund when no one bet
            // on the winning side. A lost bet claims nothing, so
            // its Claim button stays disabled and never sends a
            // claim transaction. A saved row that already says lost
            // or claimed is never a refund, even though a saved
            // stub market has zero totals on both sides.
            const prevIsRefund = !prevWon && prevNoWinner &&
              row.status !== 'lost' && row.status !== 'claimed';
            const prevCanClaim = prev.status === 1 && !prevPos.claimed &&
              (prevWon || prevIsRefund);
            return (
              <div key={prev.address.toBase58()} style={{ borderTop: '1px solid #333', paddingTop: 12, marginTop: 12 }}>
                <h3 style={{ marginBottom: 4 }}>{prev.question}</h3>
                <p>Closed: {new Date(Number(prev.closeTs) * 1000).toLocaleString()} · Threshold: {microUsdToUsd(prev.thresholdMicroUsd)}</p>
                <p>Your bet: {prevPos.side === SIDE_YES ? 'Yes' : 'No'} {prevStake.toFixed(2)} USDC{prevOdds !== null ? ` at ${formatOdds(prevOdds)}` : ''}</p>
                {prev.status === 1 && (
                  <p>Result: {prev.winningSide === SIDE_YES ? 'Yes' : 'No'} won at {microUsdToUsd(prev.resolvedPriceMicroUsd)}. {prevIsRefund ? 'No one bet on the winning side, so you get a full refund.' : prevWon ? (prevPayout !== null ? `You won ${prevPayout.toFixed(2)} USDC.` : 'You won.') : 'You lost.'}{prevPos.claimed ? ' Claimed.' : ''}</p>
                )}
                {prev.status === 0 && (
                  <p>Result: waiting to settle.</p>
                )}
                <button className="btn" disabled={!publicKey || !!busy || !prevCanSettle} onClick={() => resolveMarket(prev)}>Settle</button>{' '}
                <button className="btn green" disabled={!publicKey || !!busy || !prevCanClaim} onClick={() => { if (!prevCanClaim) return; run('Claim', async () => { return new Transaction().add(await claimIx(publicKey!, prev.address, prev.mode)); }, prev); }}>{prevIsRefund ? 'Claim refund' : 'Claim winnings'}</button>
              </div>
            );
          })}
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
          <p className="footer-note">Pick a time. Bet Yes or No. Winners are paid their stake times the odds they bet at. No real money is involved.</p>
        </div>
        <div className="footer-giant" aria-hidden="true">GERDA</div>
        <p className="footer-powered">Powered by <a href="https://www.helius.dev" target="_blank" rel="noopener">Helius</a> · <a href="https://pyth.network" target="_blank" rel="noopener">Pyth</a> · <a href="https://solana.com" target="_blank" rel="noopener">Solana</a></p>
      </footer>
    </div>
  );
}
