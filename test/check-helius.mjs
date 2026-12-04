import { Connection, PublicKey } from '@solana/web3.js';
const HELIUS = process.env.HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';
const PROGRAM_ID = new PublicKey('13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv');
const CREATOR = new PublicKey('2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb');
function pda(id) {
  const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(id), true);
  return PublicKey.findProgramAddressSync([Buffer.from('market'), CREATOR.toBuffer(), b], PROGRAM_ID)[0];
}
const now = Math.floor(Date.now()/1000);
for (const url of [HELIUS, 'https://api.devnet.solana.com']) {
  const conn = new Connection(url, 'confirmed');
  const t0 = Date.now();
  const h = await conn.getSlot().catch(e => 'ERR ' + e.message);
  console.log(url.slice(0, 45), 'health', h, Date.now()-t0, 'ms');
  for (const [label, base, dur] of [['30m',1000000,1800],['1h',2000000,3600],['4h',3000000,14400],['1d',4000000,86400]]) {
    const id = base + Math.floor(now/dur);
    const addr = pda(id);
    const t1 = Date.now();
    try {
      const info = await conn.getAccountInfo(addr);
      console.log(' ', label, 'id', id, 'ms', Date.now()-t1, info ? `FOUND ${info.data.length} bytes` : 'NOT FOUND');
    } catch (e) { console.log(' ', label, 'id', id, 'ERROR', e.message); }
  }
}
