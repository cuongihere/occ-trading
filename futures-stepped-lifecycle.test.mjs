import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {BrowserFutures} from './futures-browser-service.mjs';
import {steppedTrade} from './test-support/step-stop-exchange.mjs';

const writes=(state,at)=>state.calls.slice(at).filter(c=>['DELETE','POST'].includes(c.method));
const saved=path=>JSON.parse(readFileSync(path,'utf8'));
async function moved(t){
 const fx=await steppedTrade(t);
 fx.fillLeg('TP1');await fx.s.monitor();
 assert.equal(fx.s.activeProtection.stop.step,1,fx.s.error);
 return fx;
}

test('Fixed-stop monitoring keeps the confirmed original SL while a legacy TP is triggering',async t=>{
 const {s,state,findLeg}=await steppedTrade(t,{enabled:false});
 findLeg('TP1').algoStatus='TRIGGERING';
 const start=state.calls.length;
 await s.monitor();
 assert.equal(s.halted,false,s.error);assert.equal(s.armed,true);
 assert.deepEqual(writes(state,start),[]);
 assert.equal(s.activeProtection.stop.clientId,findLeg('SL').clientAlgoId);
});

test('A triggered moved STOP and lagging nonzero positionRisk cannot cause an extra MARKET close',async t=>{
 const fx=await moved(t),{s,state,api}=fx,fetchFn=api.fetchFn;
 const triggering=fx.findLeg('SL1');triggering.algoStatus='TRIGGERING';
 const whileTriggering=state.calls.length;await s.monitor();
 assert.deepEqual(writes(state,whileTriggering),[]);assert.equal(s.halted,false);
 const [before]=await api.get('/fapi/v3/positionRisk',{symbol:s.symbol});
 fx.fillLeg('SL1');const start=state.calls.length;
 let lag=true;
 api.fetchFn=async(url,opts)=>{
  const res=await fetchFn(url,opts);
  if(lag&&new URL(url).pathname==='/fapi/v3/positionRisk')return {...res,json:async()=>[before]};
  return res;
 };
 await s.monitor();
 assert.equal(s.halted,true);assert.deepEqual(writes(state,start),[]);
 lag=false;await s.monitor();
 assert.equal(s.halted,false,s.error);assert.equal(s.armed,true);
 assert.equal(s.activeProtection,null);assert.equal(state.algos.length,0);
 assert.ok(writes(state,start).every(c=>c.method==='DELETE'&&c.path==='/fapi/v1/algoOrder'));
});

for(const accepted of [true,false])test('Interrupted final Algo cleanup, accepted='+accepted+', uses exact readback without retrying the same DELETE',async t=>{
 const fx=await moved(t),{s,state,api}=fx,fetchFn=api.fetchFn;
 fx.fillLeg('SL1');const start=state.calls.length;
 let dropped=null,attempts=0;
 api.fetchFn=async(url,opts)=>{
  const u=new URL(url);
  if(opts.method==='DELETE'&&u.pathname==='/fapi/v1/algoOrder'){
   const id=u.searchParams.get('algoId');
   if(!dropped||id===dropped){
    dropped=id;attempts++;
    if(accepted)await fetchFn(url,opts);
    throw Error('Lost final cancellation reply');
   }
  }
  return await fetchFn(url,opts);
 };
 await s.monitor();assert.equal(s.halted,true);
 s.disarm();for(let i=0;i<8;i++)await s.monitor();
 assert.ok(state.calls.slice(start).some(c=>c.method==='GET'&&c.path==='/fapi/v1/algoOrder'&&c.p.algoId===dropped));
 assert.equal(attempts,1);assert.equal(s.armed,false);
 assert.equal(s.halted,!accepted,s.error);
 assert.equal(saved(s.protectionPath).phase,accepted?'IDLE':'PROTECTED');
 assert.equal(saved(s.intentPath).phase,accepted?'CLEARED':'STALE_ALGO_CANCEL_SENDING');
 if(!accepted){const done=state.calls.length;await s.monitor();assert.equal(state.calls.length,done);}
 assert.ok(writes(state,start).every(c=>c.method==='DELETE'));
});

for(const acceptRetry of [true,false])test('After the receive window one exactly proven orphan DELETE may be retried, accepted='+acceptRetry,async t=>{
 const fx=await moved(t),{s,state,api}=fx,fetchFn=api.fetchFn;
 fx.fillLeg('SL1');
 let target=null,count=0,offset=0,allowRecovery=false;
 api.fetchFn=async(url,opts)=>{
  const u=new URL(url);
  if(u.pathname==='/fapi/v1/time')return {ok:true,status:200,json:async()=>({serverTime:Date.now()+offset})};
  if(opts.method==='DELETE'&&u.pathname==='/fapi/v1/algoOrder'){
   const id=u.searchParams.get('algoId');
   if(target===null)target=id;
   if(id===target){
    count++;
    if(count===1||(!acceptRetry&&!allowRecovery))throw Error('The exchange never received this DELETE');
    assert.ok(saved(s.intentPath).retryAt>saved(s.intentPath).exchangeSentAt+15000);
   }
  }
  return fetchFn(url,opts);
 };
 await s.monitor();await s.monitor();assert.equal(count,1);
 const before=state.calls.length;offset=30000;
 for(let i=0;i<8;i++)await s.monitor();
 assert.equal(count,2,s.error);assert.equal(s.halted,!acceptRetry);
 assert.equal(s.armed,true);assert.equal(saved(s.protectionPath).phase,acceptRetry?'IDLE':'PROTECTED');
 assert.ok(state.calls.slice(before).filter(c=>c.path==='/fapi/v2/account').length>=2);
 if(!acceptRetry){
  assert.ok(saved(s.intentPath).retryAt);
  s.disarm();const again=new BrowserFutures({dataDir:s.dir,symbol:s.symbol,transportFactory:()=>api,credentialVault:s.vault});
  await again.connect({apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',environment:'production'});
  await assert.rejects(again.checkBinanceAndReconcile());
  assert.equal(count,2);assert.equal(again.armed,false);
  await assert.rejects(again.autoReconcile(),/Đợi Binance/);assert.equal(count,2);
  offset=60000;allowRecovery=true;
  assert.equal((await again.autoReconcile()).status,'clean');assert.equal(count,3);
  assert.equal(again.halted,false);assert.equal(again.armed,false);
  assert.equal(saved(again.intentPath).phase,'CLEARED');
 }
});

test('Restart monitors a verified moved SL before explicit arm and manual close removes exactly the remaining group',async t=>{
 const fx=await moved(t),{s,state,api}=fx;
 const next=new BrowserFutures({dataDir:s.dir,symbol:s.symbol,transportFactory:()=>api,credentialVault:s.vault});
 const start=state.calls.length,group=state.algos.map(a=>String(a.algoId)).sort();
 await next.connect({apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',environment:'production'});
 await next.monitor();
 assert.equal(next.armed,false);assert.equal(next.activeProtection?.stop.step,1,next.error);
 assert.deepEqual(writes(state,start),[]);
 await next.arm('CHAP NHAN BTC FUTURES',state.marketPrice);
 const id=next.activeProtection.entry.orderId;
 await next.manualMarketExit({role:'ALL',confirmation:'XAC NHAN ALL '+next.symbol,
  expectedEntryOrderId:id,expectedRemainingBTC:Math.abs(state.qty)});
 const ops=writes(state,start);
 assert.deepEqual(ops.filter(c=>c.method==='POST').map(c=>[c.path,c.p.symbol,c.p.reduceOnly]),
  [['/fapi/v1/order',s.symbol,'true']]);
 assert.deepEqual(ops.filter(c=>c.method==='DELETE').map(c=>c.p.algoId).sort(),group);
 assert.equal(next.halted,false,next.error);assert.equal(next.armed,true);
 assert.equal(next.activeProtection,null);assert.equal(saved(next.intentPath).phase,'CLEARED');
});

test('Manual TP1 proves the canceled TP and actual MARKET fill before placing a moved STOP',async t=>{
 const {s,api,state,findLeg}=await steppedTrade(t),original=findLeg('TP1'),fetchFn=api.fetchFn;
 api.fetchFn=async(url,opts)=>{
  const before=state.qty,params=new URLSearchParams(opts.body);
  const response=await fetchFn(url,opts);
  // A manual partial reduction leaves the other two lots open.
  if(opts.method==='POST'&&new URL(url).pathname==='/fapi/v1/order'&&params.get('reduceOnly')==='true'){
   state.qty=Number((before-Number(params.get('quantity'))).toFixed(8));
  }
  return response;
 };
 const start=state.calls.length;
 const result=await s.manualMarketExit({role:'TP1',confirmation:'XAC NHAN TP1 '+s.symbol,
  expectedEntryOrderId:s.activeProtection.entry.orderId,expectedRemainingBTC:state.qty});
 assert.equal(s.activeProtection.stop.step,1,s.error);
 const proof=saved(s.protectionPath).stepStop.manualFills.TP1;
 assert.equal(proof.orderId,result.orderId);assert.equal(proof.leg.id,String(original.algoId));
 const calls=state.calls.slice(start),ops=writes(state,start);
 assert.deepEqual(ops.map(c=>[c.method,c.path]),[
  ['DELETE','/fapi/v1/algoOrder'],['POST','/fapi/v1/order'],['POST','/fapi/v1/algoOrder'],['DELETE','/fapi/v1/algoOrder']]);
 const proofReads=calls.slice(calls.indexOf(ops[1])+1,calls.indexOf(ops[2]));
 assert.ok(proofReads.some(c=>c.path==='/fapi/v1/algoOrder'&&c.p.algoId===String(original.algoId)&&c.response.algoStatus==='CANCELED'));
 assert.ok(proofReads.some(c=>c.path==='/fapi/v1/order'&&c.p.orderId===result.orderId&&c.response.status==='FILLED'));
});
