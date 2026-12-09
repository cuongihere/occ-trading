import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,unlinkSync} from 'node:fs';
import {BrowserFutures} from './futures-browser-service.mjs';
import {FuturesTransport} from './futures-transport.mjs';
import {advanceStepStop} from './futures-step-stop.mjs';
import {steppedTrade} from './test-support/step-stop-exchange.mjs';

const credentials={apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',environment:'production'};
const mutations=(state,since)=>state.calls.slice(since).filter(c=>['POST','DELETE'].includes(c.method));
const saved=path=>JSON.parse(readFileSync(path,'utf8'));
async function reopen({s,api}){
 const next=new BrowserFutures({dataDir:s.dir,symbol:s.symbol,credentialVault:s.vault,transportFactory:()=>api});
 await next.connect(credentials);
 return next;
}
async function freshSignal(s,side,bar){
 await s.signal({id:'after-restart-'+bar,symbol:s.symbol,side,barTime:900000*bar},true);
}

for(const [side,exit] of [['LONG','SL1'],['SHORT','TP3']]){
 test('Restored '+side+' position catches up an offline TP and clears exits after '+exit+' with AUTO off',async t=>{
  const fx=await steppedTrade(t,{side}),{s,state,fillLeg,findLeg}=fx;
  s.setReverseOnSignal(true);
  const initial=s.activeProtection,previousStop=initial.stop.id;
  fillLeg('TP1');
  const start=state.calls.length,next=await reopen(fx);
  assert.equal(next.activeProtection?.entry.orderId,initial.entry.orderId,next.error);
  assert.equal(next.halted,false,next.error);assert.equal(next.armed,false);
  assert.deepEqual(mutations(state,start),[],'Open-position restart cannot submit, replace or cancel anything');
  await freshSignal(next,side==='LONG'?'SHORT':'LONG',3);
  assert.deepEqual(mutations(state,start),[],'Even an enabled reversal cannot trade with AUTO off');
  await next.monitor();
  assert.equal(next.activeProtection.stop.step,1,next.error);
  assert.equal(next.activeProtection.stop.triggerPrice,initial.entry.entryPrice);
  assert.equal(findLeg('SL'),undefined);
  assert.deepEqual(mutations(state,start).map(c=>[c.method,c.p.clientAlgoId||c.p.algoId]),[
   ['POST',initial.entry.clientPrefix+'-SL1'],['DELETE',previousStop]
  ]);
  if(exit==='TP3'){
   fillLeg('TP2');await next.monitor();assert.equal(next.activeProtection.stop.step,2,next.error);
  }
  fillLeg(exit);
  const residuals=state.algos.map(a=>String(a.algoId)).sort(),beforeCleanup=state.calls.length;
  await next.monitor();await next.monitor();
  assert.equal(next.activeProtection,null);assert.equal(next.armed,false);assert.equal(next.halted,false,next.error);
  assert.equal(state.qty,0);assert.deepEqual(state.algos,[]);
  assert.deepEqual(mutations(state,beforeCleanup).map(c=>[c.method,c.p.algoId]).sort(),residuals.map(id=>['DELETE',id]));
  assert.equal(saved(next.protectionPath).phase,'IDLE');assert.equal(saved(next.intentPath).phase,'CLEARED');
  const flat=state.calls.length;await freshSignal(next,side,5);assert.deepEqual(mutations(state,flat),[]);
 });
}

test('An existing fixed SL remains fixed when TP1 filled offline and stepping was disabled',async t=>{
 const fx=await steppedTrade(t,{enabled:false}),{s,state,fillLeg}=fx;
 const stop=s.activeProtection.stop.id;
 fillLeg('TP1');const start=state.calls.length;
 const next=await reopen(fx);await next.monitor();
 assert.equal(next.activeProtection?.stop.id,stop,next.error);assert.equal(next.armed,false);
 assert.deepEqual(mutations(state,start),[]);
});

for(const fault of ['missing checkpoint','external entry','foreign SL','missing SL','different account quantity']){
 test('Reconnect never claims an open position with '+fault,async t=>{
  const fx=await steppedTrade(t),{s,api,state,findLeg}=fx;
  if(fault==='missing checkpoint'){
   unlinkSync(s.protectionPath);unlinkSync(s.intentPath);
  }else if(fault==='external entry')state.entry.clientOrderId='external-entry';
  else if(fault==='foreign SL')findLeg('SL').clientAlgoId='manual-stop';
  else if(fault==='missing SL')state.algos=state.algos.filter(a=>a!==findLeg('SL'));
  else{
   const get=api.get.bind(api);
   api.get=async(path,params)=>{
    const response=await get(path,params);
    if(path==='/fapi/v2/account')response.positions.find(p=>p.symbol===s.symbol).positionAmt='0';
    return response;
   };
  }
  const start=state.calls.length,next=await reopen(fx);
  assert.equal(next.activeProtection,null);assert.equal(next.armed,false);
  await next.monitor();await freshSignal(next,'SHORT',3);
  assert.deepEqual(mutations(state,start),[]);
 });
}

test('A failed verification can be retried with the symbol reconcile button while still open',async t=>{
 const fx=await steppedTrade(t),{s,api,state}=fx,entry=s.activeProtection.entry;
 const get=api.get.bind(api);let stale=true;
 api.get=async(path,params)=>{
  const response=await get(path,params);
  if(stale&&path==='/fapi/v1/order'&&String(params.orderId)===String(entry.orderId))
   return {...response,avgPrice:'1'};
  return response;
 };
 const start=state.calls.length,next=await reopen(fx);
 assert.equal(next.activeProtection,null);assert.equal(next.halted,true);
 stale=false;await next.checkBinanceAndReconcile();
 assert.equal(next.activeProtection?.entry.orderId,entry.orderId,next.error);
 assert.equal(next.halted,false,next.error);assert.equal(next.armed,false);
 assert.deepEqual(mutations(state,start),[]);
});

test('An interrupted STOP handoff after shutdown requires reconciliation before management resumes',async t=>{
 const fx=await steppedTrade(t),{s,api,state,fillLeg}=fx;
 fillLeg('TP1');
 const post=api.post.bind(api);
 api.post=async(...args)=>{api.post=post;await post(...args);throw Error('Replacement ACK not delivered');};
 await assert.rejects(advanceStepStop(s),/ACK not delivered/);
 const start=state.calls.length,next=await reopen(fx);
 await next.monitor();assert.equal(next.armed,false);assert.equal(next.activeProtection,null);
 assert.deepEqual(mutations(state,start),[]);
 await next.checkBinanceAndReconcile();
 assert.equal(next.armed,false);assert.equal(next.halted,false,next.error);assert.equal(next.activeProtection?.stop.step,1);
 assert.deepEqual(mutations(state,start).map(c=>[c.method,c.p.algoId]),[['DELETE',s.activeProtection.stop.id]]);
});

test('Disconnect and reconnect on the same service rechecks the existing trade before resuming',async t=>{
 const fx=await steppedTrade(t),{s,state,api}=fx;
 const next=await reopen(fx),entry=s.activeProtection.entry,transportOptions={
  apiKey:credentials.apiKey,apiSecret:credentials.apiSecret,fetchFn:api.fetchFn,
  environment:'production',productionConsent:'I_ACCEPT_LIVE_BTCUSDT',
  allowedSymbols:[s.symbol],unifiedConsent:'OCC_UNIFIED_SYMBOL_EXECUTOR'
 };
 const start=state.calls.length;
 next.close();assert.equal(next.api,null);await next.monitor();
 const newApi=new FuturesTransport(transportOptions);
 t.after(()=>newApi.close());
 next.transportFactory=()=>newApi;
 await next.connect(credentials);
 assert.equal(next.armed,false);assert.equal(next.halted,false,next.error);
 assert.equal(next.activeProtection?.entry.orderId,entry.orderId,next.error);
 assert.ok(state.calls.slice(start).some(c=>c.path==='/fapi/v1/order'&&c.p.orderId===entry.orderId));
 assert.deepEqual(mutations(state,start),[]);
});

test('A canceled TP and matching manual position reduction cannot impersonate an offline OCC fill',async t=>{
 const fx=await steppedTrade(t),{state,findLeg,archive}=fx,tp= findLeg('TP1');
 state.algos=state.algos.filter(a=>a!==tp);
 archive.set(String(tp.algoId),{...tp,algoStatus:'CANCELED',actualOrderId:''});
 state.qty=Number((state.qty-Number(tp.quantity)).toFixed(8));
 const start=state.calls.length,next=await reopen(fx);
 assert.equal(next.activeProtection,null);assert.equal(next.armed,false);assert.equal(next.halted,true);
 await next.monitor();assert.deepEqual(mutations(state,start),[]);
});

test('A reattached monitor never cancels a foreign exit or MARKET-closes an unverified replacement position',async t=>{
 const fx=await steppedTrade(t),{s,state,findLeg}=fx;
 const next=await reopen(fx);
 assert.equal(next.activeProtection?.entry.orderId,s.activeProtection.entry.orderId,next.error);
 assert.equal(next.armed,false);assert.equal(next.halted,false,next.error);
 // An outside trader closes OCC, cancels its exits, then enters the same side/size
 // before the monitor polls. The old exchange entry can still be looked up by ID.
 const manualExit={...findLeg('TP1'),algoId:++state.nextAlgo,clientAlgoId:'manual-position-exit'};
 state.algos=[manualExit];
 const quantity=state.qty,start=state.calls.length;
 assert.ok(quantity>0);
 await next.monitor();await next.monitor();
 assert.equal(next.halted,true);assert.equal(next.armed,false);
 assert.equal(next.recoveryStatus,'manual_required');
 assert.equal(state.qty,quantity);assert.deepEqual(state.algos,[manualExit]);
 assert.deepEqual(mutations(state,start),[]);
});

test('active AUTO cannot MARKET-close an outside same-side replacement when the managed STOP disappears',async t=>{
 const {s,state}=await steppedTrade(t,{enabled:false});
 // The old position closed and the trader reopened the same amount and side
 // between polls. A look-up of the old entry still succeeds in that situation.
 state.algos=[];
 const replacementQty=state.qty,from=state.calls.length;
 assert.ok(replacementQty>0);assert.equal(s.armed,true);
 await s.monitor();
 assert.equal(s.needsProtectionAudit,true);assert.equal(s.halted,true);
 assert.deepEqual(mutations(state,from),[]);
 assert.equal(state.qty,replacementQty);
});

test('after TP1 fill the monitor requests prompt repair of a canceled TP2 without treating TP1 as missing protection',async t=>{
 const {s,state,findLeg,fillLeg}=await steppedTrade(t,{enabled:false});
 fillLeg('TP1');await s.monitor();assert.ok(!s.needsProtectionAudit);
 const tp2=findLeg('TP2');state.algos=state.algos.filter(row=>row!==tp2);
 const since=state.calls.length;await s.monitor();
 assert.equal(s.needsProtectionAudit,true);assert.deepEqual(mutations(state,since),[]);
});
