import { Connection, PublicKey } from '@solana/web3.js';
const conn = new Connection('https://api.devnet.solana.com', 'confirmed');
const PROGRAM_ID = new PublicKey('13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv');
const CREATOR = new PublicKey('2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb');
function pda(id) {
  const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(id), true);
  return PublicKey.findProgramAddressSync([Buffer.from('market'), CREATOR.toBuffer(), b], PROGRAM_ID)[0];
}
const now = Math.floor(Date.now()/1000);
for (const [label, base, dur] of [['30m',1000000,1800],['1h',2000000,3600],['4h',3000000,14400],['1d',4000000,86400]]) {
  const id = base + Math.floor(now/dur);
  const addr = pda(id);
  const t0 = Date.now();
  try {
    const info = await conn.getAccountInfo(addr);
    console.log(label, 'id', id, 'addr', addr.toBase58(), 'ms', Date.now()-t0, info ? `FOUND ${info.data.length} bytes owner=${info.owner.toBase58()}` : 'NOT FOUND (null)');
  } catch (e) { console.log(label, 'id', id, 'ERROR', e.message); }
}
