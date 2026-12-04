import fs from 'node:fs';
import { Connection, PublicKey } from '@solana/web3.js';
const RPC='https://devnet.helius-rpc.com/?api-key='+fs.readFileSync('/home/hatch/workspace/solana-prediction-market/hidden_files/helius-rpc-url.txt','utf8').trim();
const c=new Connection(RPC,'confirmed');
const PROGRAM=new PublicKey('13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv');
const CREATOR=new PublicKey('2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb');
function pda(id){const b=new Uint8Array(8);new DataView(b.buffer).setBigUint64(0,BigInt(id),true);return PublicKey.findProgramAddressSync([Buffer.from('market'),CREATOR.toBuffer(),b],PROGRAM)[0];}
const now=Math.floor(Date.now()/1000);
const series=[['30m pari',1000000,1800,0],['1h pari',2000000,3600,0],['4h pari',3000000,14400,0],['1d pari',4000000,86400,0],['30m house',5000000,1800,1],['1h house',6000000,3600,1],['4h house',7000000,14400,1],['1d house',8000000,86400,1]];
for(const [label,base,dur,mode] of series){
  for(const epoch of [Math.floor(now/dur), Math.floor(now/dur)-1]){
    const id=base+epoch; const addr=pda(id);
    const info=await c.getAccountInfo(addr);
    if(!info){console.log(label,'id',id,'NOT FOUND');continue;}
    const d=new DataView(info.data.buffer,info.data.byteOffset,info.data.byteLength);
    const totalYes=d.getBigUint64(264,true), totalNo=d.getBigUint64(272,true);
    const status=info.data[288]; const q=new TextDecoder().decode(info.data.slice(40,200)).split('\0')[0];
    console.log(label,'id',id,'status',status,'mode',info.data[316],'Yes',Number(totalYes)/1e6,'No',Number(totalNo)/1e6,'pot',Number(totalYes+totalNo)/1e6,q,'close',new Date(Number(d.getBigInt64(240,true))*1000).toISOString());
  }
}
// positions: all program accounts owned by program, filter by size 90/94
const accts=await c.getProgramAccounts(PROGRAM,{filters:[{dataSize:94},{dataSize:90}]});
console.log('position accounts found:',accts.length);
for(const a of accts){
  const d=new DataView(a.account.data.buffer,a.account.data.byteOffset,a.account.data.byteLength);
  const market=new PublicKey(a.account.data.slice(8,40)).toBase58();
  const bettor=new PublicKey(a.account.data.slice(40,72)).toBase58();
  const side=a.account.data[72]; const claimed=a.account.data[73]!==0;
  const amtY=d.getBigUint64(74,true), amtN=d.getBigUint64(82,true);
  const odds=a.account.data.length>=94?d.getUint32(90,true)/1000:0;
  console.log('position',a.pubkey.toBase58(),'bettor',bettor,'market',market,'side',side===1?'Yes':'No','claimed',claimed,'YesAmt',Number(amtY)/1e6,'NoAmt',Number(amtN)/1e6,'lockedOdds',odds);
}
