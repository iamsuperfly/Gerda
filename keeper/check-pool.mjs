import fs from 'node:fs';
import { Connection, PublicKey } from '@solana/web3.js';
const RPC='https://devnet.helius-rpc.com/?api-key='+fs.readFileSync('../hidden_files/helius-rpc-url.txt','utf8').trim();
const c=new Connection(RPC,'confirmed');
const pool=new PublicKey('DyYghzGj2URXvdyNtmoyoxKqDBZnYC9vXxCtwCNf8L3');
const b=await c.getTokenAccountBalance(pool);
console.log('HousePool',b.value.uiAmountString,'USDC');
