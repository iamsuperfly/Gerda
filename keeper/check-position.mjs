import fs from 'node:fs';
import { Connection, PublicKey } from '@solana/web3.js';
const RPC='https://devnet.helius-rpc.com/?api-key='+fs.readFileSync('../hidden_files/helius-rpc-url.txt','utf8').trim();
const c=new Connection(RPC,'confirmed');
const PROGRAM=new PublicKey('13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv');
const CREATOR=new PublicKey('2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb');
function marketPda(id){const b=new Uint8Array(8);new DataView(b.buffer).setBigUint64(0,BigInt(id),true);return PublicKey.findProgramAddressSync([Buffer.from('market'),CREATOR.toBuffer(),b],PROGRAM)[0];}
const market=marketPda(5998002);
console.log('market',market.toBase58());
for(const w of ['9fWYTjqMYRrHiQXcxMqGo7GhhM7jkWYQhoviGZbjXGUk','Ak1xi5xqaEA6XKad1tujvqZEPF2A7MZ7a4LsWdBvE4pD','2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb']){
  const bettor=new PublicKey(w);
  const [pos]=PublicKey.findProgramAddressSync([Buffer.from('position'),market.toBuffer(),bettor.toBuffer()],PROGRAM);
  const info=await c.getAccountInfo(pos);
  console.log(w,'pos',pos.toBase58(), info?`FOUND ${info.data.length} bytes side=${info.data[72]} claimed=${info.data[73]!==0} amtYes=${Number(new DataView(info.data.buffer,info.data.byteOffset,info.data.byteLength).getBigUint64(74,true))/1e6} amtNo=${Number(new DataView(info.data.buffer,info.data.byteOffset,info.data.byteLength).getBigUint64(82,true))/1e6} odds=${info.data.length>=94?new DataView(info.data.buffer,info.data.byteOffset,info.data.byteLength).getUint32(90,true)/1000:0}`:'NOT FOUND');
}
