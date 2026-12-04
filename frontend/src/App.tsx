import { useCallback, useEffect, useMemo, useState } from 'react';
import { Transaction } from '@solana/web3.js';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { WalletMultiButton } from '@solana/wallet-adapter-react-ui';
import {
  FIRST_MARKET_QUESTION,
  FIRST_MARKET_THRESHOLD_MICRO_USD,
  SIDE_NO,
  SIDE_YES,
  baseUnitsToUsdc,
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
} from './lib/solana';
import { fetchLiveSolPrice, type LivePrice } from './lib/pyth';

const STATUS_LABEL = ['Open', 'Resolved', 'Cancelled'];
const RESOLVE_WINDOW = 600;

export default function App() {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const [livePrice, setLivePrice] = useState<LivePrice | null>(null);
  const [market, setMarket] = useState<ReturnType<typeof decodeMarket> | null>(null);
  const [marketError, setMarketError] = useState('');
  const [position, setPosition] = useState<ReturnType<typeof decodePosition> | null>(null);
  const [betSide, setBetSide] = useState<number>(SIDE_YES);
  const [betAmount, setBetAmount] = useState('5');
  const [question, setQuestion] = useState(FIRST_MARKET_QUESTION);
  const [closeInput, setCloseInput] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');

  const creator = useMemo(() => publicKey ?? null, [publicKey]);

  const marketAddress = useMemo(() => {
    if (!creator) return null;
    try {
      return marketPda(creator, BigInt(0))[0];
    } catch {
      return null;
    }
  }, [creator]);

  const loadMarket = useCallback(async () => {
    if (!marketAddress) return;
    setMarketError('');
    const conn = makeConnection();
    const info = await conn.getAccountInfo(marketAddress);
    if (!info) {
      setMarket(null);
      setMarketError('No market yet. Create it below.');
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
    if (!closeInput) {
      const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
      setCloseInput(d.toISOString().slice(0, 16));
    }
  }, [closeInput]);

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
      setNotice(`${label} confirmed.`);
      await loadMarket();
    } catch {
      setNotice(`${label} failed, try again.`);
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
    now <= Number(market.closeTs) + RESOLVE_WINDOW;
  const tapeText = livePrice
    ? `SOL $${livePrice.priceUsd.toFixed(2)}  |  YES ${yesOdds}%  |  NO ${noOdds}%  |  THRESHOLD $70.00  |  `
    : 'LOADING LIVE SOL PRICE  |  ';

  return (
    <div className="page">
      <header className="topbar">
        <div className="logo">GERDA<small>SOLANA PREDICTION MARKET</small></div>
        <div className="walletbtn"><WalletMultiButton /></div>
      </header>

      <div className="evidence">
        <span className="dot" />LIVE{' '}
        {livePrice ? (
          <>SOL <b>${livePrice.priceUsd.toFixed(2)}</b></>
        ) : (
          <>loading live price</>
        )}
        <br />Market: <b>{FIRST_MARKET_QUESTION}</b> Threshold <b>$70.00</b>, strictly above wins Yes
      </div>

      <h1 className="hero">Will SOL close above $70? <em>Every price leaves a trail.</em></h1>
      <p className="lede">Gerda is a yes or no prediction market. Bet on the outcome, the market settles on its own, winners split the pot.</p>

      <div className="steps">
        <div className="step"><div className="num">01</div><div className="t">Create the market</div><p>One question, one threshold, one close time.</p></div>
        <div className="step"><div className="num">02</div><div className="t">Bet Yes or No</div><p>Odds move with the pot.</p></div>
        <div className="step"><div className="num">03</div><div className="t">Claim your share</div><p>Winners split the pot. Losers get nothing back.</p></div>
      </div>

      <div className="tape" aria-hidden="true"><span>{tapeText}{tapeText}</span></div>

      <div className="counters">
        <div className="counter"><div className="big">$70</div><div className="lbl">Threshold</div></div>
        <div className="counter"><div className="big">{market ? baseUnitsToUsdc(pot) : '0'}</div><div className="lbl">Pot, USDC</div></div>
        <div className="counter"><div className="big">{yesOdds}%</div><div className="lbl">Yes</div></div>
      </div>

      <section className="pricecard">
        <div className="lbl">LIVE SOL PRICE</div>
        {livePrice ? (
          <div className="price">${livePrice.priceUsd.toFixed(2)}</div>
        ) : (
          <div className="price">Loading</div>
        )}
        <p style={{ fontFamily: 'Georgia, serif', margin: '10px 0 0' }}>First market: {FIRST_MARKET_QUESTION} Threshold $70.00, strictly above means Yes wins.</p>
      </section>

      <section className="card">
        <h2>Market</h2>
        {!publicKey && <p>Connect a wallet to see the market.</p>}
        {publicKey && marketError && !market && <p>{marketError}</p>}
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

      {market === null && publicKey && (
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
                    BigInt(0),
                    question,
                    BigInt(FIRST_MARKET_THRESHOLD_MICRO_USD),
                    BigInt(Math.floor(new Date(closeInput).getTime() / 1000)),
                  ),
                );
                return tx;
              })
            }
          >
            {busy === 'Create market' ? 'Working' : 'Create market'}
          </button>
        </section>
      )}

      {market !== null && market.status === 0 && (
        <section className="card">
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
          <button className="btn" disabled={!publicKey || !!busy || !canResolve} onClick={() => run('Resolve', async () => { return new Transaction().add(resolveIx(publicKey!, market.address)); })}>Resolve</button>{' '}
          <button className="btn green" disabled={!publicKey || !!busy || market.status === 0 || !position || position.claimed} onClick={() => run('Claim', async () => { return new Transaction().add(await claimIx(publicKey!, market.address)); })}>Claim winnings</button>
        </section>
      )}

      {busy && <p>Working: {busy}</p>}
      {notice && <div className="notice">{notice}</div>}

      <p className="footer">Gerda is a prediction market. No real money is involved.</p>
    </div>
  );
}
