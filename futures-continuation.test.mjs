import test from 'node:test';
import assert from 'node:assert/strict';
import {steppedTrade} from './test-support/step-stop-exchange.mjs';
import {BrowserFutures} from './futures-browser-service.mjs';
import {hasContinuation,continuationHistory} from './futures-continuation.mjs';
import {LiveStatsLedger} from './binance-live-stats.mjs';

async function fixture(t,{side='LONG',symbol='DOTUSDT'}={}){
 const fx=await steppedTrade(t,{side,symbol}),{s,state,api}=fx;
 s.config={...s.config,continuationEnabled:true,continuationMarginUSDT:20,continuationMaxAdds:2};
 // Persist settings as if selected before initial entry.
 const {writeFileSync}=await import('node:fs');writeFileSync(s.path,JSON.stringify(s.config));
 const rows=[],amounts=new Map();
 const sync=()=>{for(const o of state.orders.values()){
  const old=amounts.get(String(o.orderId))||0,total=Number(o.executedQty);
  if(total>old){rows.push({id:String(rows.length+1),orderId:String(o.orderId),symbol:s.symbol,positionSide:'BOTH',
   side:o.side,qty:String(Number((total-old).toFixed(9))),price:o.avgPrice,time:Date.now()});amounts.set(String(o.orderId),total);}
 }};
 const get=api.get.bind(api),post=api.post.bind(api);
 api.get=async(path,p)=>{
  if(path!=='/fapi/v1/userTrades')return get(path,p);
  sync();const found=rows.filter(r=>p.fromId?BigInt(r.id)>=BigInt(p.fromId):p.orderId?String(r.orderId)===String(p.orderId):true);
  return p.fromId?found.slice(0,p.limit):found.slice(-p.limit);
 };
 api.post=async(path,p)=>{
  while(state.orders.has(String(state.nextId)))state.nextId++;
  const before=state.qty,basis=state.entryPrice;
  const ack=await post(path,p);
  if(path==='/fapi/v1/order'&&p.type==='MARKET'&&p.reduceOnly!=='true'){
   const q=Number(p.quantity),total=Number((Math.abs(before)+q).toFixed(3));
   state.qty=total*(p.side==='BUY'?1:-1);state.entryPrice=(Math.abs(before)*basis+q*state.marketPrice)/total;
  }else if(path==='/fapi/v1/order'&&p.reduceOnly==='true'){
   state.qty=Number((before+(p.side==='BUY'?1:-1)*Number(p.quantity)).toFixed(3));
  }
  sync();return ack;
 };
 let bar=900000;
 const signal=()=>({id:'continuation-'+bar,kind:'CONTINUATION',eligible:true,symbol:s.symbol,side,barTime:bar,time:Date.now(),candleClose:state.marketPrice});
 const quote=()=>({symbol:s.symbol,live:true,lastPrice:state.marketPrice,lastReceivedAt:Date.now()});
 const add=async()=>{bar+=900000;return s.signal(signal(),true,quote);};
 const entryPosts=()=>state.calls.filter(c=>c.method==='POST'&&c.path==='/fapi/v1/order'&&c.p.reduceOnly!=='true');
 return {...fx,rows,sync,signal,quote,add,entryPosts};
}
test('a terminal partial MARKET fill rebases only executed lots, never requested lots',async t=>{
 const {s,api,state,add}=await fixture(t);const post=api.post.bind(api);let before;
 api.post=async(path,p)=>{
  if(path==='/fapi/v1/order'&&p.reduceOnly!=='true'){
   before={qty:state.qty,price:state.entryPrice};
   // Model a final IOC-like terminal partial result at the HTTP boundary.
   const qty=Number(p.quantity),executed=Number((qty/2).toFixed(3));
   const ack=await post(path,{...p,quantity:String(executed)});
   const o=state.orders.get(String(ack.orderId));o.origQty=p.quantity;o.status='EXPIRED';
   return {...ack,status:'EXPIRED'};
  }
  return post(path,p);
 };
 await add();assert.equal(s.halted,false,s.error);
 assert.equal(s.activeProtection.entry.qty,Math.abs(state.qty));
 assert.ok(Math.abs(state.qty)>Math.abs(before.qty));assert.equal(state.algos.length,4);
});
test('a still-working partial entry halts, preserves full STOP and recovers only after terminal readback',async t=>{
 const {s,api,state,add,entryPosts}=await fixture(t);const post=api.post.bind(api);let order;
 api.post=async(path,p)=>{const ack=await post(path,p);if(path==='/fapi/v1/order'){
  order=state.orders.get(String(ack.orderId));order.status='PARTIALLY_FILLED';
 }return ack;};
 await assert.rejects(add(),/chưa kết thúc/);assert.equal(s.halted,true);
 assert.ok(state.algos.some(a=>a.orderType==='STOP_MARKET'&&a.closePosition));
 const count=entryPosts().length;
 order.status='FILLED';assert.equal((await s.autoReconcile()).status,'protected');assert.equal(entryPosts().length,count);
});
test('old TP filling during addition is attributed and only the actual net remainder gets new TP quantities',async t=>{
 const {s,api,state,fillLeg,add}=await fixture(t);const post=api.post.bind(api);let once=true;
 api.post=async(path,p)=>{const ack=await post(path,p);if(path==='/fapi/v1/order'&&once){once=false;fillLeg('TP1');}return ack;};
 await add();assert.equal(s.halted,false,s.error);assert.equal(s.activeProtection.entry.qty,Math.abs(state.qty));
 assert.equal(Number(s.activeProtection.tps.reduce((a,b)=>a+b.qty,0).toFixed(3)),Math.abs(state.qty));
 assert.equal(state.algos.length,4);
});
test('old full STOP firing after the additional fill closes the cycle and cleans only its owned exits',async t=>{
 const {s,api,state,fillLeg,add,entryPosts}=await fixture(t);const post=api.post.bind(api);let once=true;
 api.post=async(path,p)=>{const ack=await post(path,p);if(path==='/fapi/v1/order'&&once){once=false;fillLeg('SL');}return ack;};
 const count=entryPosts().length;await add();assert.equal(state.qty,0);assert.equal(s.activeProtection,null);
 assert.equal(entryPosts().length,count+1);assert.equal(state.algos.length,0);assert.equal(hasContinuation(s),false);
});
test('unknown extra fill blocks adoption rather than taking custody of unrelated trading',async t=>{
 const {s,api,rows,add}=await fixture(t);const post=api.post.bind(api);
 api.post=async(path,p)=>{const ack=await post(path,p);if(path==='/fapi/v1/order')rows.push({
  id:String(rows.length+1),orderId:'99999999',symbol:s.symbol,positionSide:'BOTH',side:'BUY',qty:'0.001',time:Date.now()});return ack;};
 await assert.rejects(add(),/ngoài OCC/);assert.equal(s.halted,true);assert.equal(hasContinuation(s),true);
});
test('AUTO OFF after full-stop preparation cancels only the guard and never sends an entry',async t=>{
 const {s,api,state,fillLeg,add,entryPosts}=await fixture(t);fillLeg('TP1');await s.monitor();
 const post=api.post.bind(api);api.post=async(path,p)=>{const ack=await post(path,p);if(p.clientAlgoId?.endsWith('-GSL'))s.disarm();return ack;};
 const count=entryPosts().length;await assert.rejects(add(),/AUTO/);assert.equal(hasContinuation(s),true);
 assert.equal((await s.autoReconcile()).status,'protected');assert.equal(s.armed,false);
 assert.equal(entryPosts().length,count);assert.equal(hasContinuation(s),false);assert.equal(s.activeProtection.stop.step,1);
 assert.ok(!state.algos.some(a=>a.clientAlgoId.endsWith('-GSL')));
});
test('manual TP and full close still operate on the rebased total and clean its protections',async t=>{
 const {s,state,add}=await fixture(t);await add();const cp=s.activeProtection,total=Math.abs(state.qty);
 await s.manualMarketExit({role:'TP1',confirmation:'XAC NHAN TP1 '+s.symbol,
  expectedEntryOrderId:cp.entry.orderId,expectedRemainingBTC:total});
 assert.ok(Math.abs(state.qty)<total);assert.ok(s.activeProtection,s.error);
 await s.manualMarketExit({role:'ALL',confirmation:'XAC NHAN ALL '+s.symbol,
  expectedEntryOrderId:s.activeProtection.entry.orderId,expectedRemainingBTC:Math.abs(state.qty)});
 assert.equal(state.qty,0);assert.equal(s.activeProtection,null);assert.equal(state.algos.length,0);
});
for(const side of ['LONG','SHORT'])test(`${side} adds once, resets net SL/TP, preserves group history and enforces max and dedupe`,async t=>{
 const {s,state,add,entryPosts,signal,quote}=await fixture(t,{side});
 const oldQty=state.qty,oldRoot=s.activeProtection.entry.clientPrefix;
 state.marketPrice*=side==='LONG'?1.002:.998;
 await add();assert.equal(s.halted,false,s.error);assert.ok(Math.abs(state.qty)>Math.abs(oldQty));
 assert.equal(s.activeProtection.entry.qty,Math.abs(state.qty));assert.equal(s.activeProtection.entry.entryPrice,state.entryPrice);
 assert.equal(s.activeProtection.entry.continuation.count,1);assert.equal(s.activeProtection.entry.continuation.root,oldRoot);
 assert.equal(state.algos.length,4);assert.equal(state.algos.filter(a=>a.orderType==='STOP_MARKET').length,1);
 assert.equal(Number(s.activeProtection.tps.reduce((n,t)=>n+t.qty,0).toFixed(3)),Math.abs(state.qty));
 assert.equal(hasContinuation(s),false);
 const before=entryPosts().length;await s.signal(signal(),true,quote);assert.equal(entryPosts().length,before);
 await add();assert.equal(s.activeProtection.entry.continuation.count,2,s.error);
 await add();assert.equal(entryPosts().length,before+1);assert.match(s.events.at(-1).message,/số lần/);
 const ledger=new LiveStatsLedger(s.ledgerPath,{symbol:s.symbol});
 const entries=ledger.orders().filter(o=>o.role==='ENTRY');ledger.close();
 assert.equal(entries.length,3);assert.ok(entries.every(e=>e.group_id===oldRoot));
 assert.equal(continuationHistory(s).aliases[s.activeProtection.entry.clientPrefix],oldRoot);
});
test('after TP1 a full-position guard is verified before entry, then TP stages restart and step SL works again',async t=>{
 const {s,state,fillLeg,add,entryPosts}=await fixture(t);fillLeg('TP1');await s.monitor();
 assert.equal(s.activeProtection.stop.step,1,s.error);const oldSL=s.activeProtection.stop.triggerPrice;
 const post=s.api.post.bind(s.api);let covered=false;
 s.api.post=async(path,p)=>{
  if(path==='/fapi/v1/order'&&p.reduceOnly!=='true'){
   covered=state.algos.some(a=>a.clientAlgoId.endsWith('-GSL')&&a.closePosition&&Number(a.triggerPrice)===oldSL);
   assert.equal(covered,true);
  }
  return post(path,p);
 };
 const before=entryPosts().length;await add();assert.equal(entryPosts().length,before+1);assert.equal(covered,true);
 assert.equal(s.activeProtection.stop.step,undefined);assert.ok(s.activeProtection.stop.triggerPrice<oldSL);
 assert.deepEqual(s.activeProtection.tps.map(t=>t.role),['TP1','TP2','TP3']);assert.equal(state.algos.length,4);
 fillLeg('TP1');await s.monitor();assert.equal(s.activeProtection.stop.step,1,s.error);
});
test('lost entry ACK reconciles the exact order after restart without re-submitting and keeps AUTO off',async t=>{
 const {s,state,api,add,entryPosts}=await fixture(t);const post=api.post.bind(api);
 api.post=async(path,p)=>{const ack=await post(path,p);if(path==='/fapi/v1/order')throw Error('lost entry ACK');return ack;};
 await assert.rejects(add(),/lost entry ACK/);assert.equal(hasContinuation(s),true);
 const before=entryPosts().length;api.post=post;
 const next=new BrowserFutures({dataDir:s.dir,symbol:s.symbol,transportFactory:()=>api,credentialVault:s.vault});
 await next.connect({apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',environment:'production'});
 if(hasContinuation(next))await next.autoReconcile();
 assert.equal(entryPosts().length,before);assert.equal(next.armed,false);assert.equal(next.halted,false,next.error);
 assert.equal(next.activeProtection.entry.continuation.count,1);assert.equal(next.activeProtection.entry.qty,Math.abs(state.qty));
});
test('lost replacement STOP ACK resumes transfer without duplicate SL or entry',async t=>{
 const {s,api,state,add,entryPosts}=await fixture(t);const post=api.post.bind(api);let lost=false;
 api.post=async(path,p)=>{const ack=await post(path,p);if(path==='/fapi/v1/algoOrder'&&!lost){lost=true;throw Error('lost stop ACK');}return ack;};
 await assert.rejects(add(),/lost stop ACK/);const count=entryPosts().length;
 assert.equal((await s.autoReconcile()).status,'protected');assert.equal(entryPosts().length,count);
 assert.equal(state.algos.length,4);assert.equal(hasContinuation(s),false);
});
test('disabled, stale, wrong side, AUTO off and insufficient balance never add or cancel protections',async t=>{
 const {s,state,add,signal,quote}=await fixture(t);const ids=state.algos.map(a=>a.algoId),at=state.calls.length;
 s.config.continuationEnabled=false;await add();s.config.continuationEnabled=true;
 await assert.rejects(s.signal({...signal(),barTime:9e6},true,()=>({...quote(),lastReceivedAt:Date.now()-6000})),/giá trực tiếp/);
 await s.signal({...signal(),side:'SHORT'},true,quote);
 s.armed=false;await add();s.armed=true;state.wallet=200;
 await assert.rejects(add(),/số dư/);
 assert.deepEqual(state.algos.map(a=>a.algoId),ids);assert.ok(state.calls.slice(at).every(c=>c.method==='GET'));
});

test('a full-position guard firing before entry sends no addition and can reconcile FLAT',async t=>{
 const {s,api,state,fillLeg,add,entryPosts}=await fixture(t);fillLeg('TP1');await s.monitor();
 const post=api.post.bind(api);api.post=async(path,p)=>{const ack=await post(path,p);
  if(p.clientAlgoId?.endsWith('-GSL'))fillLeg('GSL');return ack;};
 const count=entryPosts().length;await assert.rejects(add(),/SL phủ tổng/);
 assert.equal((await s.autoReconcile()).status,'clean');assert.equal(state.qty,0);
 assert.equal(entryPosts().length,count);assert.equal(state.algos.length,0);assert.equal(hasContinuation(s),false);
});
