import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserFutures} from './futures-browser-service.mjs';
import {adoptExchangePosition,hasAdoptionTransfer} from './futures-adopt-position.mjs';
import {steppedTrade} from './test-support/step-stop-exchange.mjs';
import {existsSync,unlinkSync} from 'node:fs';

async function bare(t){
 const fx=await steppedTrade(t),{s,state,api}=fx;
 s.disarm();s.activeProtection=null;s.previousProtection=null;
 for(const f of [s.intentPath,s.protectionPath])if(existsSync(f))unlinkSync(f);
 state.entry.clientOrderId='manual-entry';state.algos=[];
 const rows=[],seen=new Set();
 const extra=(orderId,side,qty)=>rows.push({id:String(rows.length+20),orderId:String(orderId),qty:String(qty),symbol:s.symbol,side,positionSide:'BOTH',time:Date.now()});
 const add=()=>{for(const o of state.orders.values())if(o.status==='FILLED'&&!seen.has(o.orderId)){extra(o.orderId,o.side,o.executedQty);seen.add(o.orderId);}};
 const get=api.get.bind(api);
 api.get=async(path,p)=>{
  if(path!=='/fapi/v1/userTrades')return get(path,p);add();
  const filtered=rows.filter(r=>p.fromId?BigInt(r.id)>=BigInt(p.fromId):p.orderId?String(r.orderId)===String(p.orderId):true);
  return p.fromId?filtered.slice(0,p.limit):filtered.slice(-p.limit);
 };
 const take=async(options={})=>{s.busy=true;try{return await adoptExchangePosition(s,options);}finally{s.busy=false;}};
 return {...fx,take,extra};
}
test('takes the actual external XAU position, resumes after restart, moves stop after an exchange TP fill and clears on full close',async t=>{
 const {s,state,api,take,fillLeg}=await bare(t);const qty=state.qty,at=state.calls.length;
 const result=await take();assert.equal(result.status,'protected');assert.equal(state.qty,qty);
 assert.equal(state.algos.length,4);assert.equal(s.activeProtection.entry.entryPrice,state.entryPrice);
 assert.equal(s.activeProtection.entry.qty,qty);assert.match(result.orderId,/^ADOPT-/);
 assert.ok(state.calls.slice(at).filter(c=>c.method==='POST').every(c=>c.path==='/fapi/v1/algoOrder'));
 const again=await take();assert.equal(again.orderId,result.orderId);assert.equal(state.algos.length,4);
 const next=new BrowserFutures({dataDir:s.dir,symbol:s.symbol,transportFactory:()=>api,credentialVault:s.vault});
 await next.connect({apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',environment:'production'});
 assert.equal(next.activeProtection?.entry.orderId,result.orderId,next.error);assert.equal(next.armed,false);
 fillLeg('TP1');await next.monitor();assert.equal(next.activeProtection.stop.step,1,next.error);
 fillLeg('SL1');await next.monitor();assert.equal(next.activeProtection,null,next.error);assert.equal(state.algos.length,0);
 assert.equal(next.armed,false);
});
test('a lost protective submission adopts the exact exchange ACK on restart without another POST',async t=>{
 const {s,state,api,take}=await bare(t);const post=api.post.bind(api);let dropped=true;
 api.post=async(path,p)=>{const ack=await post(path,p);if(path==='/fapi/v1/algoOrder'&&dropped){dropped=false;throw Error('lost response');}return ack;};
 await assert.rejects(take(),/lost response/);assert.ok(hasAdoptionTransfer(s));
 const again=new BrowserFutures({dataDir:s.dir,symbol:s.symbol,transportFactory:()=>api,credentialVault:s.vault});
 await again.connect({apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',environment:'production'});
 const recovered=await again.autoReconcile();assert.equal(recovered.status,'protected',again.error);
 assert.equal(state.algos.length,4);assert.equal(state.algos.filter(r=>r.orderType==='STOP_MARKET').length,1);
 assert.equal(hasAdoptionTransfer(again),false);assert.equal(again.armed,false);
});
test('repairing an adopted missing TP proves fills since takeover and refuses a same-price manual reopen',async t=>{
 const {s,state,take,archive,extra}=await bare(t);await take();
 const old=state.algos.find(r=>r.clientAlgoId.endsWith('-TP2'));
 archive.set(String(old.algoId),{...old,algoStatus:'CANCELED'});state.algos=state.algos.filter(r=>r!==old);
 assert.equal((await s.autoReconcile()).status,'protected');assert.equal(state.algos.length,4);
 extra(900001,'SELL',state.qty);extra(900002,'BUY',state.qty);
 const stop=state.algos.find(r=>r.orderType==='STOP_MARKET');
 archive.set(String(stop.algoId),{...stop,algoStatus:'CANCELED'});state.algos=state.algos.filter(r=>r!==stop);
 const at=state.calls.length;await assert.rejects(s.autoReconcile(),/giao dịch khác/);
 assert.ok(state.calls.slice(at).every(r=>r.method==='GET'));
});
test('net lots too small to split still get the full stop and a final target for the real remainder',async t=>{
 const {s,state,take}=await bare(t);
 state.qty=.001;state.entryPrice=3654.72;
 assert.equal((await take()).status,'protected');
 assert.equal(s.activeProtection.stop.role,'SL');assert.equal(s.activeProtection.tps.length,1);
 assert.equal(s.activeProtection.tps[0].role,'TP3');assert.equal(s.activeProtection.tps[0].qty,.001);
 assert.equal((await s.autoReconcile()).status,'protected');
});
test('a TP1 executing during transfer is not recreated, its verified remainder gets the other targets and breakeven stop',async t=>{
 const {s,state,api,take,fillLeg}=await bare(t);
 const post=api.post.bind(api);let once=true,qty=state.qty;
 api.post=async(path,p)=>{
  const ack=await post(path,p);
  if(once&&p.clientAlgoId?.endsWith('-TP1')){once=false;fillLeg('TP1');}
  return ack;
 };
 await assert.rejects(take());assert.ok(hasAdoptionTransfer(s));assert.ok(state.qty<qty);
 assert.equal((await s.autoReconcile()).status,'protected');
 assert.deepEqual(s.activeProtection.tps.map(l=>l.role),['TP2','TP3']);
 assert.equal(s.activeProtection.entry.qty,state.qty);assert.equal(s.activeProtection.stop.triggerPrice,state.entryPrice);
});
test('adoption of a manual position already through its stop closes only the proven net amount',async t=>{
 const {s,state,api,take}=await bare(t);state.marketPrice=state.entryPrice*.98;state.rejectStop=true;
 const original=api.get.bind(api);
 api.get=async(path,p)=>path==='/fapi/v1/ticker/price'?{symbol:s.symbol,price:state.marketPrice,time:api.exchangeNow()}:original(path,p);
 const before=state.calls.length,res=await take();assert.equal(res.status,'clean');
 const orders=state.calls.slice(before).filter(c=>c.path==='/fapi/v1/order'&&c.method==='POST');
 assert.equal(orders.length,1);assert.equal(orders[0].p.reduceOnly,'true');assert.equal(state.qty,0);assert.equal(state.algos.length,0);
});
test('an adopted SHORT uses the actual sell basis, then an authenticated manual close removes only its protection',async t=>{
 const {s,state,take}=await bare(t);state.qty=-Math.abs(state.qty);const before=state.calls.length;
 await take();const cp=s.activeProtection;
 assert.equal(cp.entry.side,'SHORT');assert.ok(cp.stop.triggerPrice>state.entryPrice);
 assert.ok(cp.tps.every(l=>l.triggerPrice<state.entryPrice));
 const result=await s.manualMarketExit({role:'ALL',confirmation:'XAC NHAN ALL '+s.symbol,
  expectedEntryOrderId:cp.entry.orderId,expectedRemainingBTC:Math.abs(state.qty)});
 assert.equal(result.remainingBTC,0);assert.equal(state.qty,0);
 const orders=state.calls.slice(before).filter(c=>c.path==='/fapi/v1/order'&&c.method==='POST');
 assert.deepEqual(orders.map(o=>[o.p.reduceOnly,o.p.side]),[['true','BUY']]);
 assert.equal(state.algos.length,0);
});
test('an already-crossed TP1 is executed for its own size then the surviving position gets TP2, TP3 and its earned stop',async t=>{
 const {s,state,api,take}=await bare(t);state.marketPrice=state.entryPrice*1.02;
 const post=api.post.bind(api),get=api.get.bind(api);
 api.get=(path,p)=>path==='/fapi/v1/ticker/price'?Promise.resolve({symbol:s.symbol,price:state.marketPrice,time:api.exchangeNow()}):get(path,p);
 api.post=async(path,p)=>{
  if(path==='/fapi/v1/algoOrder'&&p.clientAlgoId.endsWith('-TP1'))throw Error('Binance POST /fapi/v1/algoOrder HTTP 400 (code -2021): Order would immediately trigger.');
  const before=state.qty,result=await post(path,p);
  if(path==='/fapi/v1/order'&&p.reduceOnly==='true')state.qty=Number((before-Number(p.quantity)).toFixed(8));
  return result;
 };
 const qty=state.qty;
 assert.equal((await take()).status,'protected');assert.ok(state.qty>0&&state.qty<qty);
 assert.deepEqual(s.activeProtection.tps.map(l=>l.role),['TP2','TP3']);
 assert.equal(s.activeProtection.stop.triggerPrice,state.entryPrice);
});
test('OCC reverses a verified adopted LONG into one protected native SHORT and removes all old exits',async t=>{
 const {s,state,take,signal}=await bare(t);s.setReverseOnSignal(true);await take();
 const old=s.activeProtection,oldIds=new Set([old.stop,...old.tps].map(l=>l.id));
 await s.arm('CHAP NHAN BTC FUTURES',state.marketPrice);
 const at=state.calls.length;await signal('SHORT');
 assert.equal(s.halted,false,s.error);assert.ok(state.qty<0,s.error);
 assert.equal(s.activeProtection.entry.side,'SHORT');assert.equal(s.activeProtection.entry.adoption,undefined);
 const posts=state.calls.slice(at).filter(c=>c.path==='/fapi/v1/order'&&c.method==='POST');
 assert.deepEqual(posts.map(c=>[c.p.side,c.p.reduceOnly==='true']),[['SELL',true],['SELL',false]]);
 assert.equal(state.algos.length,4);assert.ok(state.algos.every(a=>!oldIds.has(String(a.algoId))&&a.side==='BUY'));
});
