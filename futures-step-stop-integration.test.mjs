import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {BrowserFutures} from './futures-browser-service.mjs';
import {steppedTrade} from './test-support/step-stop-exchange.mjs';

const writes=calls=>calls.filter(c=>c.method==='POST'||c.method==='DELETE');
const stops=state=>state.algos.filter(a=>a.orderType==='STOP_MARKET');
const stateOnDisk=path=>JSON.parse(readFileSync(path,'utf8'));

async function checkMove(fx,role,nextPrice){
 const {s,state}=fx,before=state.calls.length,old=stops(state)[0];
 fx.fillLeg(role);
 await s.monitor();
 const calls=state.calls.slice(before),ops=writes(calls);
 assert.equal(s.halted,false,s.error);assert.equal(stops(state).length,1);
 const [stop]=stops(state);
 assert.equal(Number(stop.triggerPrice),Number(nextPrice));
 assert.ok(stop.reduceOnly||stop.closePosition);
 assert.equal(stop.side,old.side);
 if(!stop.closePosition)assert.equal(Number(stop.quantity),Math.abs(state.qty));
 assert.deepEqual(ops.map(c=>[c.path,c.method]),[['/fapi/v1/algoOrder','POST'],['/fapi/v1/algoOrder','DELETE']]);
 assert.equal(ops[1].p.algoId,String(old.algoId));
 assert.ok(calls.slice(calls.indexOf(ops[0])+1,calls.indexOf(ops[1])).some(c=>
  c.path==='/fapi/v1/openAlgoOrders'&&c.response?.some(a=>a.algoId===stop.algoId&&a.algoStatus==='NEW')),
  'The replacement STOP must already be active before removal of its predecessor');
 assert.equal(String(stateOnDisk(s.protectionPath).stop.id),String(stop.algoId));
 const at=state.calls.length;await s.monitor();
 assert.deepEqual(writes(state.calls.slice(at)),[],'Duplicate ticks cannot repeat a change');
}
for(const side of ['LONG','SHORT']){
 for(const exit of ['SL1','SL2','TP3'])test(side+' exits via '+exit+', clears owned orders and accepts the next OCC signal',async t=>{
  const fx=await steppedTrade(t,{side}),{s,state}=fx,entry=s.activeProtection.entry;
  const tp1=fx.findLeg('TP1').triggerPrice;
  await checkMove(fx,'TP1',entry.entryPrice);
  if(exit!=='SL1')await checkMove(fx,'TP2',tp1);
  fx.fillLeg(exit);
  assert.equal(state.qty,0);
  const remaining=state.algos.map(a=>String(a.algoId)).sort(),start=state.calls.length;
  await s.monitor();
  assert.equal(s.halted,false,s.error);assert.equal(s.armed,true);
  assert.equal(s.activeProtection,null);assert.equal(s.previousProtection,null);
  assert.equal(state.algos.length,0);
  const clean=writes(state.calls.slice(start));
  assert.ok(clean.every(c=>c.method==='DELETE'&&c.path==='/fapi/v1/algoOrder'));
  assert.deepEqual(clean.map(c=>c.p.algoId).sort(),remaining);
  assert.equal(stateOnDisk(s.protectionPath).phase,'IDLE');assert.equal(stateOnDisk(s.intentPath).phase,'CLEARED');
  await fx.signal(side==='LONG'?'SHORT':'LONG');
  assert.ok(s.activeProtection,s.error);assert.notEqual(s.activeProtection.entry.orderId,entry.orderId);
  assert.equal(state.algos.length,4);
 });
}
for(const symbol of ['BTCUSDT','NEARUSDT'])test(symbol+' signed stop rotation and cleanup remain scoped to this symbol',async t=>{
 const fx=await steppedTrade(t,{symbol}),{s,state}=fx,entry=s.activeProtection.entry;
 const start=state.calls.length;await checkMove(fx,'TP1',entry.entryPrice);
 fx.fillLeg('SL1');await s.monitor();
 assert.equal(s.halted,false,s.error);assert.equal(s.activeProtection,null);assert.equal(state.algos.length,0);
 assert.ok(writes(state.calls.slice(start)).every(call=>call.p.symbol===symbol));
});
test('Fixed SL retains its price after TP1 and TP2 when the per-symbol option is off',async t=>{
 const fx=await steppedTrade(t,{enabled:false}),old=fx.findLeg('SL'),start=fx.state.calls.length;
 for(const role of ['TP1','TP2']){fx.fillLeg(role);await fx.s.monitor();}
 assert.equal(fx.s.halted,false,fx.s.error);
 assert.deepEqual(fx.findLeg('SL'),old);assert.deepEqual(writes(fx.state.calls.slice(start)),[]);
});
test('Partial execution waits, then moves exactly once when the remaining TP1 quantity actually fills',async t=>{
 const fx=await steppedTrade(t),old=fx.findLeg('SL'),start=fx.state.calls.length;
 fx.fillLeg('TP1',{quantity:.001});await fx.s.monitor();
 assert.deepEqual(writes(fx.state.calls.slice(start)),[]);assert.deepEqual(fx.findLeg('SL'),old);
 await checkMove(fx,'TP1',fx.s.activeProtection.entry.entryPrice);
});
test('Rejected replacement keeps original stop and can still finish and clean a fully closed position',async t=>{
 const fx=await steppedTrade(t),{s,state}=fx,old=fx.findLeg('SL'),start=state.calls.length;
 fx.rejectStep(-2022);fx.fillLeg('TP1');await s.monitor();await s.monitor();
 assert.deepEqual(fx.findLeg('SL'),old);
 const rejected=writes(state.calls.slice(start));
 assert.equal(rejected.length,1,s.error);
 assert.equal(rejected[0].method,'POST');
 fx.fillLeg('SL');await s.monitor();
 assert.equal(s.halted,false,s.error);assert.equal(s.armed,true);assert.equal(state.algos.length,0);
 assert.equal(s.activeProtection,null);
});
test('A candle through both targets and a manually canceled TP do not authorize any stop move',async t=>{
 const fx=await steppedTrade(t),{s,state}=fx,old=fx.findLeg('SL');
 state.marketPrice=Number(fx.findLeg('TP2').triggerPrice)*1.01;
 const since=state.calls.length;await s.monitor();
 assert.deepEqual(writes(state.calls.slice(since)),[]);
 const tp1=fx.findLeg('TP1');
 state.algos=state.algos.filter(a=>a!==tp1);
 fx.archive.set(String(tp1.algoId),{...tp1,algoStatus:'CANCELED',actualOrderId:''});
 await s.monitor();
 assert.deepEqual(writes(state.calls.slice(since)),[]);assert.deepEqual(fx.findLeg('SL'),old);
});
test('TP1 and TP2 filled between two observations advance straight to the original TP1 price',async t=>{
 const fx=await steppedTrade(t),{s,state}=fx,original=fx.findLeg('SL'),target=fx.findLeg('TP1');
 fx.fillLeg('TP1');fx.fillLeg('TP2');const since=state.calls.length;await s.monitor();
 assert.equal(s.halted,false,s.error);assert.equal(s.activeProtection.stop.step,2,s.error);
 assert.equal(Number(fx.findLeg('SL2').triggerPrice),Number(target.triggerPrice));
 const ops=writes(state.calls.slice(since));
 assert.deepEqual(ops.map(c=>c.method),['POST','DELETE']);
 assert.equal(ops[1].p.algoId,String(original.algoId));assert.equal(stops(state).length,1);
});
test('Opted-in XAU can still reverse after a moved STOP, clearing the old group before opposite entry',async t=>{
 const fx=await steppedTrade(t),{state,s}=fx;
 await checkMove(fx,'TP1',s.activeProtection.entry.entryPrice);
 const old=state.algos.map(a=>String(a.algoId)).sort(),start=state.calls.length;
 s.setReverseOnSignal(true);await fx.signal('SHORT');
 assert.equal(s.halted,false,s.error);assert.equal(s.activeProtection?.entry.side,'SHORT',s.error);
 const ops=writes(state.calls.slice(start)),open=ops.findIndex(c=>c.path==='/fapi/v1/order'&&c.method==='POST'&&c.p.reduceOnly!=='true');
 assert.ok(open>0);
 assert.deepEqual(ops.slice(0,open).filter(c=>c.method==='DELETE').map(c=>c.p.algoId).sort(),old);
 assert.equal(state.algos.length,4);assert.ok(state.algos.every(a=>!old.includes(String(a.algoId))));
});
for(const lost of ['POST','DELETE'])test('Lost '+lost+' reply during replacement resolves on subsequent monitors without duplicating a write',async t=>{
 const fx=await steppedTrade(t),{s,state,api}=fx,fetchFn=api.fetchFn,old=fx.findLeg('SL');
 let drop=true;
 api.fetchFn=async(url,opts)=>{
  const res=await fetchFn(url,opts);
  if(drop&&new URL(url).pathname==='/fapi/v1/algoOrder'&&opts.method===lost){
   drop=false;throw Error('Mock connection lost after Binance accepted '+lost);
  }
  return res;
 };
 fx.fillLeg('TP1');const start=state.calls.length;
 await s.monitor();await s.monitor();await s.monitor();
 assert.equal(s.halted,false,s.error);assert.equal(s.armed,true);
 assert.equal(stops(state).length,1);assert.equal(s.activeProtection.stop.step,1,s.error);
 const ops=writes(state.calls.slice(start));
 assert.deepEqual(ops.map(c=>c.method),['POST','DELETE']);
 assert.equal(ops[1].p.algoId,String(old.algoId));
 fx.fillLeg('SL1');await s.monitor();
 assert.equal(state.algos.length,0);assert.equal(s.activeProtection,null);assert.equal(s.armed,true);
});
test('The replacement SL can fill before the old SL is canceled without stranding the old protection group',async t=>{
 const fx=await steppedTrade(t),{s,state,api}=fx,fetchFn=api.fetchFn;
 let drop=true;
 api.fetchFn=async(url,opts)=>{
  const result=await fetchFn(url,opts);
  if(drop&&new URL(url).pathname==='/fapi/v1/algoOrder'&&opts.method==='POST'){
   drop=false;fx.fillLeg('SL1');
  }
  return result;
 };
 fx.fillLeg('TP1');const start=state.calls.length;
 await s.monitor();await s.monitor();await s.monitor();
 assert.equal(s.halted,false,s.error);assert.equal(s.armed,true);assert.equal(state.qty,0);
 assert.equal(state.algos.length,0);assert.equal(s.activeProtection,null);
 assert.ok(writes(state.calls.slice(start)).every(c=>c.path==='/fapi/v1/algoOrder'));
});
test('An unrelated conditional order is preserved when a stepped trade finishes',async t=>{
 const fx=await steppedTrade(t),{s,state}=fx;
 await checkMove(fx,'TP1',s.activeProtection.entry.entryPrice);
 fx.fillLeg('SL1');
 const other={...fx.findLeg('TP2'),algoId:357001234,clientAlgoId:'manual-exit-for-user'};
 state.algos.push(other);
 const since=state.calls.length;await s.monitor();
 assert.ok(state.algos.includes(other));
 assert.ok(!writes(state.calls.slice(since)).some(c=>c.p.algoId===String(other.algoId)));
 assert.ok(s.activeProtection);assert.equal(s.halted,true);
});

for(const lost of ['POST','DELETE'])test('Restart between STOP writes safely recovers a lost '+lost+' response and leaves AUTO OFF',async t=>{
 const fx=await steppedTrade(t),{s,state,api}=fx,fetchFn=api.fetchFn,old=fx.findLeg('SL');
 let interrupted=false;
 api.fetchFn=async(url,opts)=>{
  const res=await fetchFn(url,opts);
  if(!interrupted&&new URL(url).pathname==='/fapi/v1/algoOrder'&&opts.method===lost){
   interrupted=true;throw Error('Connection lost before application restart');
  }
  return res;
 };
 fx.fillLeg('TP1');const start=state.calls.length;await s.monitor();
 assert.ok(interrupted);assert.equal(s.hasPendingStepStop(),true);
 api.fetchFn=fetchFn;
 const next=new BrowserFutures({dataDir:s.dir,symbol:s.symbol,transportFactory:()=>api,credentialVault:s.vault});
 await next.connect({apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',environment:'production'});
 await next.checkBinanceAndReconcile();
 assert.equal(next.armed,false);assert.equal(next.halted,false,next.error);
 assert.equal(next.hasPendingStepStop(),false);
 assert.equal(stateOnDisk(next.protectionPath).stop.step,1);
 assert.deepEqual(writes(state.calls.slice(start)).map(c=>c.method),['POST','DELETE']);
 assert.ok(!state.algos.some(row=>row.algoId===old.algoId));
 assert.equal(stops(state).length,1);
});
