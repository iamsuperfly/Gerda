import fs from 'node:fs';
import { Connection, PublicKey } from '@solana/web3.js';
const RPC='https://devnet.helius-rpc.com/?api-key='+fs.readFileSync('../hidden_files/helius-rpc-url.txt','utf8').trim();
const c=new Connection(RPC,'confirmed');
const wallet=new PublicKey('9fWYTjqMYRrHiQXcxMqGo7GhhM7jkWYQhoviGZbjXGUk');
const sigs=await c.getSignaturesForAddress(wallet,{limit:10});
for(const s of sigs) console.log(s.signature, new Date(s.blockTime*1000).toISOString(), s.err, s.confirmationStatus);
// test getSignatureStatus variants on the latest sig
const sig=sigs[0].signature;
for(const opts of [{searchTransactionHistory:true},{searchTransactionHistory:false},{}]){
  try { const r=await c.getSignatureStatus(sig, opts); console.log('opts',JSON.stringify(opts),'->',JSON.stringify(r.value)); } catch(e){ console.log('opts',JSON.stringify(opts),'ERROR',e.message); }
}
