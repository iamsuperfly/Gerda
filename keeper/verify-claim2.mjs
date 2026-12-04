import fs from 'node:fs';
import { Connection, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddress } from '@solana/spl-token';
const KEY=fs.readFileSync('../hidden_files/helius-rpc-url.txt','utf8').trim();
const RPC='https://devnet.helius-rpc.com/?api-key='+KEY;
const c=new Connection(RPC,'confirmed');
const PROGRAM=new PublicKey('13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv');
const USDC=new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const USER=new PublicKey('9fWYTjqMYRrHiQXcxMqGo7GhhM7jkWYQhoviGZbjXGUk');
const CREATOR=new PublicKey('2L2rThbRv4vBgWQfMhTVoq5BgeEUjbC9gwdQ7BN49hDb');
function pda(seeds){return PublicKey.findProgramAddressSync(seeds,PROGRAM)[0];}
function marketPda(id){const b=new Uint8Array(8);new DataView(b.buffer).setBigUint64(0,BigInt(id),true);return pda([Buffer.from('market'),CREATOR.toBuffer(),b]);}
const market=marketPda(5998002);
const pos=pda([Buffer.from('position'),market.toBuffer(),USER.toBuffer()]);
const vault=pda([Buffer.from('vault'),market.toBuffer()]);
const pool=pda([Buffer.from('house')]);
const ata=await getAssociatedTokenAddress(USDC,USER);
const ix=new TransactionInstruction({programId:PROGRAM,keys:[
 {pubkey:USER,isSigner:true,isWritable:true},
 {pubkey:market,isSigner:false,isWritable:true},
 {pubkey:pos,isSigner:false,isWritable:true},
 {pubkey:vault,isSigner:false,isWritable:true},
 {pubkey:ata,isSigner:false,isWritable:true},
 {pubkey:TOKEN_PROGRAM_ID,isSigner:false,isWritable:false},
 {pubkey:pool,isSigner:false,isWritable:true},
],data:Buffer.from([4])});
const {blockhash}=await c.getLatestBlockhash('confirmed');
const tx=new Transaction().add(ix); tx.recentBlockhash=blockhash; tx.feePayer=USER;
tx.addSignature(USER, Buffer.alloc(64));
const serialized=tx.serialize({requireAllSignatures:false,verifySignatures:false}).toString('base64');
const res=await fetch(RPC,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'simulateTransaction',params:[serialized,{sigVerify:false,commitment:'confirmed',encoding:'base64'}]})});
const j=await res.json();
console.log(JSON.stringify(j.result?.value ?? j,null,2));
const bal=await c.getTokenAccountBalance(ata).catch(()=>null);
const poolBal=await c.getTokenAccountBalance(pool);
console.log('user USDC now (unchanged by sim):',bal?bal.value.uiAmount:0,'pool USDC now:',poolBal.value.uiAmount);
