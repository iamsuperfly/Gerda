import fs from 'node:fs';
import { Connection, PublicKey } from '@solana/web3.js';
const RPC='https://devnet.helius-rpc.com/?api-key='+fs.readFileSync('../hidden_files/helius-rpc-url.txt','utf8').trim();
const c=new Connection(RPC,'confirmed');
const PROGRAM=new PublicKey('13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv');
const CREATOR=new PublicKey('2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb');
function pda(id){const b=new Uint8Array(8);new DataView(b.buffer).setBigUint64(0,BigInt(id),true);return PublicKey.findProgramAddressSync([Buffer.from('market'),CREATOR.toBuffer(),b],PROGRAM)[0];}
for(const id of [5998002,1998002]){
  const addr=pda(id); const info=await c.getAccountInfo(addr);
  const d=new DataView(info.data.buffer,info.data.byteOffset,info.data.byteLength);
  console.log('market',id,'status',info.data[288],'winningSide',info.data[289],'(1=Yes,2=No)','threshold',Number(d.getBigUint64(200,true))/1e6,'resolvedPrice',Number(d.getBigInt64(290,true))/1e6,'resolvedAt',Number(d.getBigInt64(298,true)),new Date(Number(d.getBigInt64(298,true))*1000).toISOString(),'totalYes',Number(d.getBigUint64(264,true))/1e6,'totalNo',Number(d.getBigUint64(272,true))/1e6);
}
