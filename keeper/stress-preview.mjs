// usage: node stress-preview.mjs ASSET PRICE THR TIMELEFT YES NO SIDE STAKE LOCKED_ODDS [YES_LIAB NO_LIAB]
// prints current odds and cashout preview using frontend houseOdds.ts formula
// YES and NO are total stakes in USDC. YES_LIAB and NO_LIAB are the capped
// payouts owed on each side, in USDC, when given. When they are not given,
// liability is estimated as stake times the base odds for that side, one
// pass, which is close enough for a diagnostic preview. Inventory skew,
// fix 2, 5 Dec 2026: shift = 0.35 * net liability share * total / (total + 50).
function normCdf(z){const s=z<0?-1:1;const x=Math.abs(z)/Math.SQRT2;const t=1/(1+0.3275911*x);const e=1-(((((1.061405429*t-1.453152027)*t+1.421413741)*t-0.284496736)*t+0.254829592)*t*Math.exp(-x*x));return 0.5*(1+s*e);}
function clamp(v,lo,hi){return Math.min(hi,Math.max(lo,v));}
const [,,asset,price,thr,tau,ty,tn,side,stake,locked,lyArg,lnArg]=process.argv;
const sigma=asset==='ETH'?0.010:0.030;
const t=Math.max(Number(tau),30); const sig=sigma*Math.sqrt(t/3600);
const z=Math.log(Number(price)/Number(thr))/sig;
let p=normCdf(z);
const baseYes=clamp(1/p/1.05,1.01,50), baseNo=clamp(1/(1-p)/1.05,1.01,50);
let ly = lyArg !== undefined ? Number(lyArg) : Number(ty)*baseYes;
let ln = lnArg !== undefined ? Number(lnArg) : Number(tn)*baseNo;
const tot=ly+ln;
if(tot>0) p=clamp(p+0.35*((ly-ln)/tot)*(tot/(tot+50)),0.01,0.99);
const yes=clamp(1/p/1.05,1.01,50), no=clamp(1/(1-p)/1.05,1.01,50);
const cur=side==='Yes'?yes:no;
const cash=Math.min(Number(stake)*Number(locked)/cur*0.95, Number(stake)*Number(locked));
console.log(JSON.stringify({asset,price:Number(price),thr:Number(thr),timeLeft:Number(tau),yesProb:+p.toFixed(4),yesOdds:+yes.toFixed(3),noOdds:+no.toFixed(3),currentOdds:+cur.toFixed(3),yesLiability:+ly.toFixed(2),noLiability:+ln.toFixed(2),stake:Number(stake),lockedOdds:Number(locked),cashoutPreview:+cash.toFixed(6),cashoutCappedAt100: cash>100}));
