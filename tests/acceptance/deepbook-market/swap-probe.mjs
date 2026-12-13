import { createFork } from 'suiforge';
import { Transaction } from '@mysten/sui/transactions';
const PIN=Number(process.env.PIN);
const PKG='0xbca0cefe720330e7bb4f2283438b68de6a0e656688db4ac90d61e71fe6151fe8';
const POOL='0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407';
const SUI='0x2::sui::SUI';
const USDC='0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
const DEEP='0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';
const WHALE='0xcde6dbe01902be1f200ff03dbbd149e586847be8cee15235f82750d9b06c0e04';
const fork=await createFork({checkpoint:PIN,port:19243,dataDir:'.suiforge-swap-probe/data',whale:WHALE,seedAddresses:[WHALE],seedObjects:[POOL,'0x6']});
console.log('status',JSON.stringify(await fork.status()));
fork.phase('setup'); const a=await fork.ephemeral(6_000_000_000n); console.log('actor',a.address);
fork.phase('exploit');
for(const minOut of [1n,500_000n]){
 const tx=new Transaction();
 const [suiIn]=tx.splitCoins(tx.gas,[2_000_000_000n]);
 const zeroDeep=tx.moveCall({target:'0x2::coin::zero',typeArguments:[DEEP],arguments:[]});
 const [quoteOut,baseLeft,deepLeft]=tx.moveCall({target:`${PKG}::pool::swap_exact_base_for_quote`,typeArguments:[SUI,USDC],arguments:[tx.object(POOL),suiIn,zeroDeep,tx.pure.u64(minOut),tx.object('0x6')]});
 tx.transferObjects([quoteOut,baseLeft,deepLeft],a.address);
 try{const r=await a.execute(tx);console.log('minOut',minOut.toString(),'digest',r.digest,'events',(r.events?.events??[]).map(e=>e.eventType).join(' | '),'balanceChanges',JSON.stringify(r.balanceChanges));}
 catch(e){console.log('minOut',minOut.toString(),'ABORT',String(e).slice(0,600));}
 console.log('balances SUI',(await fork.balance(a.address,SUI)).toString(),'USDC',(await fork.balance(a.address,USDC)).toString());
}
await Promise.race([fork.close(),new Promise(r=>setTimeout(r,5000))]); process.exit(0);
