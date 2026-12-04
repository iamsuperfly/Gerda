import fs from 'node:fs';
import { Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddress } from '@solana/spl-token';
const RPC='https://devnet.helius-rpc.com/?api-key='+fs.readFileSync('../hidden_files/helius-rpc-url.txt','utf8').trim();
const c=new Connection(RPC,'confirmed');
const MINT=new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
for(const [label,w] of [['user main','9fWYTjqMYRrHiQXcxMqGo7GhhM7jkWYQhoviGZbjXGUk'],['bettor','Ak1xi5xqaEA6XKad1tujvqZEPF2A7MZ7a4LsWdBvE4pD'],['deploy/house','2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb'],['HousePool','DyYghzGj2URXvdyNtmoyoxKqDBZnYC9vXxCtwCNf8L3']]){
  const ata=await getAssociatedTokenAddress(MINT,new PublicKey(w));
  const b=await c.getTokenAccountBalance(ata).catch(()=>null);
  console.log(label, b? b.value.uiAmountString+' USDC':'no token account');
}
