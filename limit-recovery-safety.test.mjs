import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {BrowserFutures} from './futures-browser-service.mjs';
import {setup} from './test-support/xau-exchange.mjs';

const credentials={apiKey:'mock-xau-key',apiSecret:'mock-xau-secret'};
const signal={id:'xau-limit-recovery-safety',symbol:'XAUUSDT',side:'LONG',barTime:900000,
 candleClose:3656.55,crossPrice:3654.72,triggerPrice:3654.72};
const intent=s=>JSON.parse(readFileSync(s.intentPath,'utf8'));
const orderPosts=state=>state.calls.filter(c=>c.method==='POST'&&c.path==='/fapi/v1/order');
const closes=state=>orderPosts(state).filter(c=>c.p.reduceOnly==='true');
const cancels=state=>state.calls.filter(c=>c.method==='DELETE'&&c.path==='/fapi/v1/order');
const algoPosts=state=>state.calls.filter(c=>c.method==='POST'&&c.path==='/fapi/v1/algoOrder');
function intercept(api,handler){
 const original=api.fetchFn;
 api.fetchFn=(url,options)=>{
  const u=new URL(url),method=options.method;
  const p=Object.fromEntries(new URLSearchParams(method==='POST'?options.body:u.search));
  return handler({method,path:u.pathname,p},()=>original(url,options));
 };
}
function partialFill(state){
 Object.assign(state.entry,{status:'PARTIALLY_FILLED',executedQty:'0.090',
  avgPrice:'3654.72',cumQuote:'328.92480'});
 state.qty=.09;
}
async function restart(s,api){
 const restored=new BrowserFutures({dataDir:s.dir,symbol:'XAUUSDT',transportFactory:()=>api,
  credentialVault:{exists:()=>true,load:()=>({...credentials}),save:()=>{},delete:()=>{}}});
 await restored.connect({...credentials,environment:'production'});
 return restored;
}
function assertOneEntry(state){
 const entries=orderPosts(state).filter(c=>c.p.reduceOnly!=='true');
 assert.equal(entries.length,1,'Recovery must never submit a second entry');
 assert.equal(entries[0].p.type,'LIMIT');
 assert.equal(entries[0].p.symbol,'XAUUSDT');
}

test('Lost partial-close ACK is reconciled by its original client ID without a second MARKET',async t=>{
 const {s,state}=await setup(t);
 await s.signal(signal,true);partialFill(state);state.loseCloseAck=true;
 await s.pollLimit();
 assert.equal(s.halted,true);assert.equal(s.armed,false);assert.ok(s.pendingLimit);
 assert.equal(state.qty,0,'The accepted close already reached the exchange');
 const sending=intent(s);
 assert.equal(sending.phase,'LIMIT_PARTIAL_CLOSE_SENDING');assert.ok(sending.exitId);
 assert.equal(closes(state).length,1);assert.equal(cancels(state).length,1);
 await s.pollLimit();await s.pollLimit();
 assert.equal(closes(state).length,1);assert.equal(cancels(state).length,1);
 assertOneEntry(state);
 assert.ok(state.calls.some(c=>c.method==='GET'&&c.path==='/fapi/v1/order'&&
  c.p.origClientOrderId===sending.exitId),'Read back the original close, never replace it');
 assert.equal(s.pendingLimit,null);assert.equal(intent(s).phase,'CLEARED');
 assert.equal(s.halted,true);assert.equal(s.armed,false);
 assert.equal(algoPosts(state).length,0);
});

test('Unresolved partial-close readback remains halted with exactly one close POST across repeated polls',async t=>{
 const {s,state,api}=await setup(t);
 await s.signal(signal,true);partialFill(state);state.loseCloseAck=true;
 await s.pollLimit();
 const sending=intent(s);assert.equal(sending.phase,'LIMIT_PARTIAL_CLOSE_SENDING');
 let closeReads=0;
 intercept(api,async(request,next)=>{
  if(request.method==='GET'&&request.path==='/fapi/v1/order'&&request.p.origClientOrderId===sending.exitId){
   closeReads++;throw Error('Close query still unavailable');
  }
  return next();
 });
 await s.pollLimit();await s.pollLimit();
 assert.equal(closeReads,2,'Each poll attempts only the original close readback');
 assert.equal(closes(state).length,1);assert.equal(cancels(state).length,1);
 assertOneEntry(state);
 assert.ok(s.pendingLimit);assert.equal(s.halted,true);assert.equal(s.armed,false);
 assert.equal(intent(s).phase,'LIMIT_PARTIAL_CLOSE_SENDING');
 assert.equal(intent(s).exitId,sending.exitId);
 assert.equal(s.events.some(e=>e.type==='LIMIT_PARTIAL_CLOSED'),false);
});

test('Partial-close checkpoint survives restart and verifies the original close without any replacement',async t=>{
 const {s,state,api}=await setup(t);
 await s.signal(signal,true);partialFill(state);state.loseCloseAck=true;
 await s.pollLimit();
 const sending=intent(s);
 assert.equal(sending.phase,'LIMIT_PARTIAL_CLOSE_SENDING');
 const restored=await restart(s,api);
 assert.ok(restored.pendingLimit,'Restart must retain the pending close reconciliation task');
 assert.equal(restored.pendingLimit.clientId,sending.clientId);
 assert.equal(restored.armed,false);assert.equal(restored.halted,true);
 await restored.pollLimit();
 assert.equal(closes(state).length,1);assert.equal(cancels(state).length,1);
 assertOneEntry(state);
 assert.equal(restored.pendingLimit,null);assert.equal(intent(restored).phase,'CLEARED');
 assert.equal(restored.armed,false);assert.equal(restored.halted,true);
});

test('Accepted cancellation with a lost DELETE ACK is cleared from terminal readback without another DELETE',async t=>{
 const {s,state,api}=await setup(t);
 await s.signal(signal,true);
 intercept(api,async(request,next)=>{
  const response=await next();
  if(request.method==='DELETE'&&request.path==='/fapi/v1/order')
   throw Error('Accepted cancel ACK lost');
  return response;
 });
 await assert.rejects(()=>s.cancelOpenLimit(),/unknown|reconcile/i);
 assert.equal(state.entry.status,'CANCELED');assert.equal(s.limitCancelUncertain,true);
 assert.ok(s.pendingLimit);assert.equal(intent(s).phase,'LIMIT_CANCEL_SENDING');
 await s.pollLimit();await s.pollLimit();
 assert.equal(cancels(state).length,1);assert.equal(closes(state).length,0);
 assertOneEntry(state);
 assert.equal(s.pendingLimit,null);assert.equal(s.limitCancelUncertain,false);
 assert.equal(intent(s).phase,'CLEARED');assert.equal(state.qty,0);
 assert.equal(algoPosts(state).length,0);assert.equal(s.armed,false);
});

test('automatic reconciliation retries only an expired cancellation of the same live LIMIT, even when the retry ACK is lost',async t=>{
 const {s,state,api}=await setup(t);
 await s.signal(signal,true);
 let now=api.exchangeNow(),deletes=0;
 api.exchangeNow=()=>now;
 intercept(api,async(request,next)=>{
  if(request.path==='/fapi/v1/time')return {ok:true,status:200,json:async()=>({serverTime:now})};
  if(request.method==='DELETE'&&request.path==='/fapi/v1/order'){
   const saved=intent(s);
   assert.equal(saved.phase,'LIMIT_CANCEL_SENDING');assert.equal(saved.cancelAttemptAt,now);
   assert.equal(saved.cancelObservedAt,null);
   assert.equal(request.p.orderId,String(state.entry.orderId));assert.equal(request.p.origClientOrderId,state.entry.clientOrderId);
   if(++deletes===1)throw Error('Cancel never reached exchange');
   await next();throw Error('Cancel accepted but response lost');
  }
  return next();
 });
 await assert.rejects(s.cancelOpenLimit(),/unknown/);
 now+=15000;
 await assert.rejects(s.autoReconcile(),/Đợi Binance/);
 assert.equal(deletes,1);
 now++;
 await assert.rejects(s.autoReconcile(),/unknown/);
 assert.equal(deletes,2);assert.equal(state.entry.status,'CANCELED');
 assert.equal((await s.autoReconcile()).status,'clean');
 assert.equal(s.pendingLimit,null);assert.equal(s.halted,false);assert.equal(s.armed,false);
 assert.equal(intent(s).phase,'CLEARED');assert.equal(deletes,2);assertOneEntry(state);
});

test('restarted legacy cancel waits a full Binance window and requires the same order on both signed endpoints',async t=>{
 const {s,state,api}=await setup(t);
 await s.signal(signal,true);
 s.saveIntent({...s.pendingLimit,phase:'LIMIT_CANCEL_SENDING'});
 const restored=await restart(s,api);
 let now=api.exchangeNow(),wrong=true;
 api.exchangeNow=()=>now;
 intercept(api,async(request,next)=>{
  if(request.path==='/fapi/v1/time')return {ok:true,status:200,json:async()=>({serverTime:now})};
  if(wrong&&request.path==='/fapi/v1/openOrders')
   return {ok:true,status:200,json:async()=>[{...state.entry,clientOrderId:'manual-limit'}]};
  return next();
 });
 await assert.rejects(restored.autoReconcile(),/Đã ghi mốc/);
 assert.equal(intent(restored).cancelObservedAt,now);
 now+=15000;
 await assert.rejects(restored.autoReconcile(),/Đợi Binance/);
 now++;
 await assert.rejects(restored.autoReconcile(),/không đúng orderId/);
 assert.equal(cancels(state).length,0);assert.ok(restored.pendingLimit);
 wrong=false;
 assert.equal((await restored.autoReconcile()).status,'clean');
 assert.equal(cancels(state).length,1);assert.equal(restored.halted,false);assertOneEntry(state);
});

test('A full fill racing an uncertain DELETE is protected once from terminal readback',async t=>{
 const {s,state,api,fill}=await setup(t);
 await s.signal(signal,true);
 intercept(api,async(request,next)=>{
  if(request.method==='DELETE'&&request.path==='/fapi/v1/order'){
   state.calls.push(request);
   fill();
   throw Error('Cancel outcome lost while LIMIT filled');
  }
  return next();
 });
 await assert.rejects(()=>s.cancelOpenLimit(),/unknown|reconcile/i);
 assert.equal(state.entry.status,'FILLED');assert.equal(s.limitCancelUncertain,true);
 await s.pollLimit();await s.pollLimit();
 assert.equal(cancels(state).length,1);assert.equal(closes(state).length,0);
 assertOneEntry(state);
 assert.equal(s.pendingLimit,null);assert.equal(s.activeProtection?.entry.symbol,'XAUUSDT');
 assert.equal(s.activeProtection.entry.qty,.273);
 assert.deepEqual(algoPosts(state).map(c=>c.p.type),[
  'STOP_MARKET','TAKE_PROFIT_MARKET','TAKE_PROFIT_MARKET','TAKE_PROFIT_MARKET']);
 assert.equal(s.armed,false);assert.equal(s.halted,true);
});

test('A restarted pending LIMIT durably records cancel-in-flight and never repeats DELETE after a second restart',async t=>{
 const {s,state,api}=await setup(t);
 await s.signal(signal,true);
 const restored=await restart(s,api);
 assert.equal(restored.pendingLimit.phase,'LIMIT_PENDING');
 await restored.pollLimit();
 assert.equal(cancels(state).length,0,'Restart alone keeps the original working order until its deadline');
 restored.pendingLimit.expiresAt=Date.now()-1;
 let returnStaleNew=false;
 intercept(api,async(request,next)=>{
  if(request.method==='GET'&&request.path==='/fapi/v1/order'&&returnStaleNew)
   return {ok:true,status:200,json:async()=>({...state.entry,status:'NEW'})};
  const response=await next();
  if(request.method==='DELETE'&&request.path==='/fapi/v1/order'){
   returnStaleNew=true;
   throw Error('Cancel accepted, ACK lost, query snapshot delayed');
  }
  return response;
 });
 await restored.pollLimit();
 assert.equal(cancels(state).length,1);assert.equal(state.entry.status,'CANCELED');
 assert.equal(intent(restored).phase,'LIMIT_CANCEL_SENDING',
  'Spreading the restored pending object must not overwrite the new durable phase');
 const twiceRestarted=await restart(restored,api);
 assert.equal(twiceRestarted.limitCancelUncertain,true);
 assert.equal(twiceRestarted.pendingLimit.phase,'LIMIT_CANCEL_SENDING');
 await twiceRestarted.pollLimit();await twiceRestarted.pollLimit();
 assert.equal(cancels(state).length,1,'Stale NEW after restart cannot authorize a second DELETE');
 assert.equal(intent(twiceRestarted).phase,'LIMIT_CANCEL_SENDING');
 assert.ok(twiceRestarted.pendingLimit);
 returnStaleNew=false;await twiceRestarted.pollLimit();
 assert.equal(twiceRestarted.pendingLimit,null);assert.equal(intent(twiceRestarted).phase,'CLEARED');
 assert.equal(cancels(state).length,1);assert.equal(closes(state).length,0);
 assertOneEntry(state);
});

for(const accepted of [false,true])test(
 'Failed STOP POST '+(accepted?'with accepted exchange STOP':'with rejection')+' never repeats the STOP during halted polling',async t=>{
 const {s,state,api,fill}=await setup(t);
 await s.signal(signal,true);
 intercept(api,async(request,next)=>{
  if(request.method==='POST'&&request.path==='/fapi/v1/algoOrder'&&request.p.type==='STOP_MARKET'){
   if(accepted){await next();throw Error('STOP accepted but ACK lost');}
   state.calls.push(request);
   return {ok:false,status:400,json:async()=>({code:-2010,msg:'Mock STOP rejected'})};
  }
  return next();
 });
 fill();await s.pollLimit();
 assert.equal(s.pendingLimit,null);assert.equal(s.halted,true);assert.equal(s.armed,false);
 const mutations=state.calls.filter(c=>['POST','DELETE'].includes(c.method)).length;
 await s.pollLimit();await s.pollLimit();
 assert.equal(state.calls.filter(c=>['POST','DELETE'].includes(c.method)).length,mutations);
 assertOneEntry(state);
 assert.deepEqual(algoPosts(state).map(c=>c.p.type),['STOP_MARKET']);
 if(accepted){
  assert.equal(closes(state).length,0);assert.equal(state.qty,.273);
  assert.equal(state.algos.length,1);assert.equal(state.algos[0].orderType,'STOP_MARKET');
  assert.equal(s.events.some(e=>e.type==='STOP_STILL_ACTIVE'),true);
 }else{
  assert.equal(closes(state).length,1);assert.equal(state.qty,0);
  assert.equal(state.algos.length,0);
 }
});

test('Rejected TP preserves the already verified exchange STOP and never resubmits protection on later polls',async t=>{
 const {s,state,api,fill}=await setup(t);
 await s.signal(signal,true);
 intercept(api,async(request,next)=>{
  if(request.method==='POST'&&request.path==='/fapi/v1/algoOrder'&&request.p.type==='TAKE_PROFIT_MARKET'){
   state.calls.push(request);
   return {ok:false,status:400,json:async()=>({code:-2010,msg:'Mock TP rejected'})};
  }
  return next();
 });
 fill();await s.pollLimit();
 const originalStop=state.algos[0];
 assert.equal(originalStop?.orderType,'STOP_MARKET');assert.equal(originalStop.closePosition,true);
 assert.equal(s.pendingLimit,null);assert.equal(s.halted,true);assert.equal(s.armed,false);
 await s.pollLimit();await s.pollLimit();
 assert.deepEqual(algoPosts(state).map(c=>c.p.type),['STOP_MARKET','TAKE_PROFIT_MARKET']);
 assert.equal(state.algos.length,1);assert.equal(state.algos[0].algoId,originalStop.algoId);
 assert.equal(state.qty,.273);assert.equal(closes(state).length,0);
 assert.equal(state.calls.some(c=>c.method==='DELETE'),false);
 assert.equal(s.events.some(e=>e.type==='STOP_STILL_ACTIVE'),true);
 assertOneEntry(state);
});

test('Accepted LIMIT with lost ACK recovers only its original client ID, then protects the fill once',async t=>{
 const {s,state,api}=await setup(t,{fillImmediately:true});
 intercept(api,async(request,next)=>{
  const response=await next();
  if(request.method==='POST'&&request.path==='/fapi/v1/order'&&request.p.type==='LIMIT'){
   state.blockOrderReads=true;
   throw Error('LIMIT accepted but ACK lost');
  }
  return response;
 });
 await s.signal(signal,true);
 assert.ok(s.pendingLimit,'Missing ACK must retain the exact submitted client ID');
 assert.equal(s.pendingLimit.orderId,null);assert.equal(intent(s).phase,'LIMIT_SENDING');
 const clientId=intent(s).clientId;
 assert.equal(clientId,state.entry.clientOrderId);assert.equal(s.halted,true);assert.equal(s.armed,false);
 state.blockOrderReads=false;
 await s.pollLimit();await s.pollLimit();
 assertOneEntry(state);assert.equal(closes(state).length,0);assert.equal(cancels(state).length,0);
 assert.ok(state.calls.some(c=>c.method==='GET'&&c.path==='/fapi/v1/order'&&
  c.p.origClientOrderId===clientId));
 assert.equal(s.pendingLimit,null);assert.equal(s.activeProtection?.entry.symbol,'XAUUSDT');
 assert.equal(s.activeProtection.entry.orderId,String(state.entry.orderId));
 assert.deepEqual(algoPosts(state).map(c=>c.p.type),[
  'STOP_MARKET','TAKE_PROFIT_MARKET','TAKE_PROFIT_MARKET','TAKE_PROFIT_MARKET']);
 assert.equal(intent(s).phase,'PROTECTED');
});
