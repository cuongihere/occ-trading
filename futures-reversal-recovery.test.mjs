import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setup} from './test-support/xau-exchange.mjs';
import {BrowserFutures} from './futures-browser-service.mjs';
import {FuturesTransport} from './futures-transport.mjs';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';

const credentials={apiKey:'mock-xau-key',apiSecret:'mock-xau-secret'};
const vault=()=>({exists:()=>true,load:()=>({...credentials}),save(){},delete(){}});
const writes=state=>state.calls.filter(c=>c.method!=='GET');
const deletes=state=>state.calls.filter(c=>c.method==='DELETE');
const posts=state=>state.calls.filter(c=>c.method==='POST');
const readIntent=s=>JSON.parse(readFileSync(s.intentPath,'utf8'));
const readCheckpoint=s=>new ProtectionCheckpoint(s.protectionPath).load();

// Reproduce the durable state of the released executor after Binance accepted
// its reduceOnly close but a subsequent account snapshot still showed exposure.
// The HTTP boundary is mocked; the real transport and protection coordinator
// create the original position and its exact recorded Algo identities.
async function interrupted(t,{phase='REVERSE_CLOSE_SENDING',legacy=false}={}){
 const fx=await setup(t,{fillImmediately:true,allowMarketEntry:true});
 fx.s.reverseSettleWait=async()=>{};
 await fx.s.signal({id:'original-xau-entry',symbol:'XAUUSDT',side:'LONG',barTime:900000,
  candleClose:3656.55,crossPrice:3654.72,triggerPrice:3654.72},true);
 assert.ok(fx.s.activeProtection?.entry,fx.s.error||'Original OCC entry must be protected');
 assert.equal(readCheckpoint(fx.s).phase,'PROTECTED');
 const managed=structuredClone(fx.s.activeProtection),qty=fx.state.qty;
 const closeId='OCCM-ffffffffffffff';
 const intent={phase,oldClientId:managed.entry.clientPrefix,closeId,at:Date.now(),
  ...(!legacy?{oldEntryId:String(managed.entry.orderId),qty,targetSide:'SHORT',barTime:1800000}:{})};
 fx.s.saveIntent(intent);
 const ack=await fx.api.post('/fapi/v1/order',{symbol:'XAUUSDT',positionSide:'BOTH',side:'SELL',
  type:'MARKET',reduceOnly:'true',quantity:String(qty),newClientOrderId:closeId,newOrderRespType:'RESULT'});
 if(phase==='REVERSE_CLOSE_FILLED')fx.s.saveIntent({...intent,closeOrderId:String(ack.orderId)});
 fx.s.halted=true;fx.s.error='Đảo chiều chưa được xác nhận: Binance did not confirm BTCUSDT FLAT';
 fx.s.disarm();
 const closed=fx.state.orders.get(String(ack.orderId));
 const canceled=new Map(),baseFetch=fx.api.fetchFn;
 // Model signed individual Algo queries as well as active-order snapshots.
 // Canceled identities remain queryable after leaving openAlgoOrders.
 fx.api.fetchFn=async(url,options)=>{
  const parsed=new URL(url),path=parsed.pathname,p=Object.fromEntries(parsed.searchParams);
  if(options.method==='GET'&&path==='/fapi/v1/algoOrder'){
   const row=fx.state.algos.find(a=>String(a.algoId)===p.algoId||a.clientAlgoId===p.clientAlgoId)||
    [...canceled.values()].find(a=>String(a.algoId)===p.algoId||a.clientAlgoId===p.clientAlgoId);
   fx.state.calls.push({method:'GET',path,p,response:row?{...row}:null});
   if(!row)throw Error('Unknown mocked recovery Algo identity');
   return {ok:true,status:200,json:async()=>({...row})};
  }
  const old=options.method==='DELETE'&&path==='/fapi/v1/algoOrder'?
   fx.state.algos.find(a=>String(a.algoId)===p.algoId):null;
  const response=await baseFetch(url,options);
  if(old)canceled.set(String(old.algoId),{...old,algoStatus:'CANCELED'});
  return response;
 };
 return {...fx,managed,closed,closeId,canceled,beforeWrites:writes(fx.state).length,
  beforePosts:posts(fx.state).length,beforeDeletes:deletes(fx.state).length};
}
function replaceRead(fx,path,transform){
 const fetchFn=fx.api.fetchFn;
 fx.api.fetchFn=async(url,options)=>{
  const response=await fetchFn(url,options);
  if(options.method!=='GET'||new URL(url).pathname!==path)return response;
  const body=transform(await response.json());
  return {...response,json:async()=>body};
 };
}
function assertNoNewOrders(fx){
 assert.equal(posts(fx.state).length,fx.beforePosts,'Recovery must never close again, reopen a stale signal, or submit protection');
}
function assertRecovered(fx,s=fx.s){
 assert.equal(s.halted,false,s.error);assert.equal(s.armed,false,'Recovery must leave AUTO OFF');
 assert.equal(s.activeProtection,null);assert.equal(s.previousProtection,null);
 assert.equal(s.pendingLimit,null);assert.equal(s.recoveryStatus,'recovered');
 assert.equal(readIntent(s).phase,'CLEARED');assert.equal(readCheckpoint(s).phase,'IDLE');
 assert.equal(fx.state.qty,0);assert.equal(fx.state.algos.length,0);assertNoNewOrders(fx);
}
async function assertBlocked(fx,s=fx.s){
 await assert.rejects(s.checkBinanceAndReconcile());
 assert.equal(s.halted,true);assert.equal(s.armed,false);assert.equal(s.busy,false);
 assert.notEqual(readIntent(s).phase,'CLEARED');assert.notEqual(readCheckpoint(s).phase,'IDLE');
 assert.equal(writes(fx.state).length,fx.beforeWrites,'Unproven identity or FLAT state must not mutate Binance');
}
async function restart(t,fx){
 const s=new BrowserFutures({dataDir:fx.s.dir,symbol:'XAUUSDT',credentialVault:vault(),
  transportFactory:options=>new FuturesTransport({...options,fetchFn:fx.api.fetchFn})});
 s.reverseSettleWait=async()=>{};
 t.after(()=>s.api?.close());
 assert.equal(s.halted,true);assert.equal(s.activeProtection,null);assert.equal(s.armed,false);
 await s.connect({...credentials,environment:'production',remember:null});
 return s;
}

for(const phase of ['REVERSE_CLOSE_SENDING','REVERSE_CLOSE_FILLED'])test(
 'Explicit recovery of '+phase+' verifies the existing close and removes only recorded XAU protection',async t=>{
 const fx=await interrupted(t,{phase});
 const expected=new Map(fx.state.algos.map(a=>[String(a.algoId),a.clientAlgoId]));
 await fx.s.checkBinanceAndReconcile();assertRecovered(fx);
 const removed=deletes(fx.state).slice(fx.beforeDeletes);
 assert.deepEqual(new Set(removed.map(c=>c.p.algoId)),new Set(expected.keys()));
 assert.ok(removed.every(c=>c.path==='/fapi/v1/algoOrder'&&c.p.symbol==='XAUUSDT'));
 const closeRead=fx.state.calls.findIndex(c=>c.method==='GET'&&c.path==='/fapi/v1/order'&&
  (c.p.origClientOrderId===fx.closeId||c.p.orderId===String(fx.closed.orderId)));
 const firstDelete=fx.state.calls.findIndex(c=>c.method==='DELETE');
 assert.ok(closeRead>=0&&closeRead<firstDelete,'Exact signed close readback must precede any cancellation');
 const count=writes(fx.state).length;
 await fx.s.checkBinanceAndReconcile();assertRecovered(fx);
 assert.equal(writes(fx.state).length,count,'Repeating completed recovery is read-only');
});

test('A restarted interrupted reversal recovers three remaining owned Algos without replaying the opposite entry',async t=>{
 const fx=await interrupted(t);
 fx.state.algos.splice(fx.state.algos.findIndex(a=>a.clientAlgoId.endsWith('-TP1')),1);
 const s=await restart(t,fx);
 assertNoNewOrders(fx);assert.equal(s.armed,false,'Reconnect may clean a verified flat group but must not resume its signal');
 await s.checkBinanceAndReconcile();assertRecovered(fx,s);
 assert.equal(deletes(fx.state).length-fx.beforeDeletes,3);
 const next=new BrowserFutures({dataDir:s.dir,symbol:'XAUUSDT',credentialVault:vault()});
 assert.equal(next.halted,false);assert.equal(next.armed,false);assert.equal(next.previousProtection,null);
});

for(const [field,value] of [
 ['symbol','BTCUSDT'],['clientOrderId','OCCM-eeeeeeeeeeeeee'],['positionSide','LONG'],
 ['type','LIMIT'],['reduceOnly',false],['side','BUY'],['origQty','0.274'],
 ['executedQty','0.001'],['status','NEW']
])test('Mismatching reversal close '+field+' cannot cancel old protection despite a flat snapshot',async t=>{
 const fx=await interrupted(t);fx.closed[field]=value;await assertBlocked(fx);
});

for(const [field,value] of [['oldClientId','OCCM-eeeeeeeeeeeeee'],['oldEntryId','26424241000']])test(
 'Interrupted reversal '+field+' must bind the same protected entry',async t=>{
 const fx=await interrupted(t);fx.s.saveIntent({...readIntent(fx.s),[field]:value});await assertBlocked(fx);
});

test('A foreign Algo keeps all existing protection untouched during interrupted-reversal recovery',async t=>{
 const fx=await interrupted(t);
 fx.state.algos.push({...fx.state.algos[0],algoId:29000000000,clientAlgoId:'MANUAL-STOP'});
 await assertBlocked(fx);
});
test('A known Algo ID with a different client identity cannot be canceled during recovery',async t=>{
 const fx=await interrupted(t);fx.state.algos[0].clientAlgoId='MANUAL-STOP';await assertBlocked(fx);
});
for(const qty of [.001,-.001])test('Residual XAU position '+qty+' prevents reversal recovery without another close',async t=>{
 const fx=await interrupted(t);fx.state.qty=qty;await assertBlocked(fx);assert.equal(fx.state.qty,qty);
});
test('Empty positionRisk cannot prove recovery FLAT while the signed account still reports exposure',async t=>{
 const fx=await interrupted(t);
 replaceRead(fx,'/fapi/v2/account',body=>({...body,positions:body.positions.map(p=>
  p.symbol==='XAUUSDT'?{...p,positionAmt:'0.001'}:p)}));
 await assertBlocked(fx);
});
test('A new ordinary order prevents interrupted-reversal cleanup and is never canceled by recovery',async t=>{
 const fx=await interrupted(t);
 replaceRead(fx,'/fapi/v1/openOrders',()=>[{symbol:'XAUUSDT',positionSide:'BOTH',orderId:29999999,
  clientOrderId:'MANUAL-LIMIT',side:'BUY',type:'LIMIT',status:'NEW',origQty:'0.001'}]);
 await assertBlocked(fx);
});
test('An uncertain protection mutation cannot be discarded by interrupted-reversal recovery',async t=>{
 const fx=await interrupted(t);
 const uncertain={...fx.managed,phase:'SL_SENDING',inFlight:{role:'SL',clientAlgoId:fx.managed.stop.clientId,at:Date.now()}};
 new ProtectionCheckpoint(fx.s.protectionPath).save(uncertain);fx.s.activeProtection=uncertain;
 await assertBlocked(fx);
});

test('Legacy REVERSE_ALGO_CLEARING resolves an already canceled Algo by exact signed read before deleting the remaining group',async t=>{
 const fx=await interrupted(t,{phase:'REVERSE_ALGO_CLEARING',legacy:true});
 const removed={...fx.state.algos[0]};
 fx.s.saveIntent({...readIntent(fx.s),removingAlgoId:String(removed.algoId)});
 await fx.api.del('/fapi/v1/algoOrder',{symbol:'XAUUSDT',algoId:removed.algoId});
 fx.beforeWrites=writes(fx.state).length;fx.beforeDeletes=deletes(fx.state).length;
 const s=await restart(t,fx);
 await s.checkBinanceAndReconcile();assertRecovered(fx,s);
 assert.equal(deletes(fx.state).filter(c=>c.p.algoId===String(removed.algoId)).length,1,
  'An existing accepted cancellation must not be sent again after restart');
 assert.ok(fx.state.calls.some(c=>c.method==='GET'&&c.path==='/fapi/v1/algoOrder'&&
  (c.p.algoId===String(removed.algoId)||c.p.clientAlgoId===removed.clientAlgoId)));
});

test('Explicit recovery of an active legacy cancellation queries its exact identity before a verified retry',async t=>{
 const fx=await interrupted(t,{phase:'REVERSE_ALGO_CLEARING',legacy:true});
 const pending=fx.state.algos[0],start=fx.state.calls.length;
 fx.s.saveIntent({...readIntent(fx.s),removingAlgoId:String(pending.algoId)});
 await fx.s.checkBinanceAndReconcile();assertRecovered(fx);
 const calls=fx.state.calls.slice(start);
 const query=calls.findIndex(c=>c.method==='GET'&&c.path==='/fapi/v1/algoOrder'&&
  (c.p.algoId===String(pending.algoId)||c.p.clientAlgoId===pending.clientAlgoId));
 const mutation=calls.findIndex(c=>c.method==='DELETE'&&c.p.algoId===String(pending.algoId));
 assert.ok(query>=0&&mutation>query,'Persisted cancellation cannot be blindly repeated from an active-order list alone');
 assert.equal(calls.filter(c=>c.method==='DELETE'&&c.p.algoId===String(pending.algoId)).length,1);
});
test('An individual pending-cancellation readback with a different client identity blocks every deletion',async t=>{
 const fx=await interrupted(t,{phase:'REVERSE_ALGO_CLEARING',legacy:true});
 fx.s.saveIntent({...readIntent(fx.s),removingAlgoId:String(fx.state.algos[0].algoId)});
 replaceRead(fx,'/fapi/v1/algoOrder',body=>({...body,clientAlgoId:'MANUAL-STOP'}));
 await assertBlocked(fx);
});

test('A position appearing during the pending Algo readback prevents even the first cancellation retry',async t=>{
 const fx=await interrupted(t,{phase:'REVERSE_ALGO_CLEARING',legacy:true});
 fx.s.saveIntent({...readIntent(fx.s),removingAlgoId:String(fx.state.algos[0].algoId)});
 const fetchFn=fx.api.fetchFn;
 fx.api.fetchFn=async(url,options)=>{
  const response=await fetchFn(url,options);
  if(options.method==='GET'&&new URL(url).pathname==='/fapi/v1/algoOrder')fx.state.qty=.001;
  return response;
 };
 await assertBlocked(fx);assert.equal(fx.state.qty,.001);assert.equal(fx.state.algos.length,4);
});

test('Position changing after the first verified cancellation stops all further cleanup',async t=>{
 const fx=await interrupted(t),fetchFn=fx.api.fetchFn;
 let first=true;
 fx.api.fetchFn=async(url,options)=>{
  const result=await fetchFn(url,options);
  if(first&&options.method==='DELETE'&&new URL(url).pathname==='/fapi/v1/algoOrder'){
   first=false;fx.state.qty=.001;
  }
  return result;
 };
 await assert.rejects(fx.s.checkBinanceAndReconcile());
 assert.equal(deletes(fx.state).length-fx.beforeDeletes,1);
 assert.equal(fx.state.algos.length,3);assert.equal(fx.s.halted,true);assert.equal(fx.s.armed,false);
 assert.notEqual(readIntent(fx.s).phase,'CLEARED');assertNoNewOrders(fx);
});

test('Failure of the final flat verification preserves recovery state after the last Algo cancellation',async t=>{
 const fx=await interrupted(t),fetchFn=fx.api.fetchFn;
 fx.api.fetchFn=async(url,options)=>{
  if(options.method==='GET'&&new URL(url).pathname==='/fapi/v2/account'&&!fx.state.algos.length)
   throw Error('Mock final account snapshot unavailable');
  return fetchFn(url,options);
 };
 await assert.rejects(fx.s.checkBinanceAndReconcile());
 assert.equal(fx.state.algos.length,0);assert.equal(fx.s.halted,true);assert.equal(fx.s.armed,false);
 assert.equal(fx.s.busy,false);assert.notEqual(readIntent(fx.s).phase,'CLEARED');
 assert.notEqual(readCheckpoint(fx.s).phase,'IDLE');assertNoNewOrders(fx);
});

test('Restart after the final CLEARED intent write fails can finish verified cleanup without new exchange mutations',async t=>{
 const fx=await interrupted(t),saveIntent=fx.s.saveIntent.bind(fx.s);
 fx.s.saveIntent=intent=>{
  if(intent.phase==='CLEARED')throw Error('Mock final intent write unavailable');
  return saveIntent(intent);
 };
 await assert.rejects(fx.s.checkBinanceAndReconcile(),/Mock final intent write unavailable/);
 assert.equal(fx.state.qty,0);assert.equal(fx.state.algos.length,0);
 assert.equal(fx.s.halted,true);assert.equal(fx.s.armed,false);
 assert.notEqual(readIntent(fx.s).phase,'CLEARED');
 const completedWrites=writes(fx.state).length;
 fx.s.saveIntent=saveIntent;
 const s=await restart(t,fx);
 await s.checkBinanceAndReconcile();assertRecovered(fx,s);
 assert.equal(writes(fx.state).length,completedWrites,
  'Finishing local persistence after verified cleanup must not create another Binance mutation');
});

for(const changed of ['new position','foreign Algo','unverified close'])test(
 'A finalization marker cannot bypass '+changed+' after restart',async t=>{
 const fx=await interrupted(t),saveIntent=fx.s.saveIntent.bind(fx.s);
 fx.s.saveIntent=intent=>{
  if(intent.phase==='CLEARED')throw Error('Mock final intent write unavailable');
  return saveIntent(intent);
 };
 await assert.rejects(fx.s.checkBinanceAndReconcile(),/Mock final intent write unavailable/);
 fx.s.saveIntent=saveIntent;
 if(changed==='new position')fx.state.qty=.001;
 if(changed==='foreign Algo')fx.state.algos.push({symbol:'XAUUSDT',algoId:29000000000,
  clientAlgoId:'MANUAL-STOP',positionSide:'BOTH',side:'SELL',orderType:'STOP_MARKET',
  algoStatus:'NEW',closePosition:true,triggerPrice:'3618.00'});
 if(changed==='unverified close')fx.closed.reduceOnly=false;
 const priorWrites=writes(fx.state).length,s=await restart(t,fx);
 await assert.rejects(s.checkBinanceAndReconcile());
 assert.equal(s.halted,true);assert.equal(s.armed,false);
 assert.notEqual(readIntent(s).phase,'CLEARED');
 assert.equal(writes(fx.state).length,priorWrites,'Finalization is read-only even when Binance state changed');
 if(changed==='new position')assert.equal(fx.state.qty,.001);
 if(changed==='foreign Algo')assert.equal(fx.state.algos[0].clientAlgoId,'MANUAL-STOP');
});
