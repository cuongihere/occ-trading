import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {syncAdoptedExits,cleanupFlatSymbolExits,cleanupAdoptedExits} from './futures-adopt-exits.mjs';
import {recordedProtectionLeg} from './futures-managed-stop.mjs';
import {protectionRequests} from './futures-protection-plan.mjs';
import {FuturesTransport} from './futures-transport.mjs';

function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'occ-exit-transfer-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const symbol='NEARUSDT',entry={symbol,qty:10,side:'LONG',clientPrefix:'OCCM-0123456789abcd',adoption:{exits:[]}};
 const plan=protectionRequests({symbol,side:'LONG',entryPrice:5,filledQty:10,stepSize:0.1,tickSize:0.01,
  clientPrefix:entry.clientPrefix},{slPercent:1,tp1Qty:33,tp2Qty:33});
 let next=90,qty=10,now=1000000,state;
 const regular=[],algos=[],writes=[];
 const algo=(p,clientId=p.clientAlgoId)=>{const r={symbol,positionSide:'BOTH',side:p.side,algoId:++next,clientAlgoId:clientId,
  orderType:p.type,algoStatus:'NEW',closePosition:p.closePosition==='true',reduceOnly:p.reduceOnly==='true',
  triggerPrice:p.triggerPrice,quantity:p.quantity||'0',workingType:p.workingType,priceProtect:false};algos.push(r);return r;};
 const limit=(id,reduceOnly)=>{const r={symbol,positionSide:'BOTH',side:reduceOnly?'SELL':'BUY',type:'LIMIT',
  status:'NEW',orderId:id,clientOrderId:'man-'+id,origQty:'10',price:'20',reduceOnly,closePosition:false};regular.push(r);return r;};
 const api={key:'testkey',exchangeNow:()=>now,async get(path,p){
  assert.equal(p.symbol,symbol);
  if(path.endsWith('/openOrders'))return regular.filter(r=>r.status==='NEW');
  if(path.endsWith('/openAlgoOrders'))return algos.filter(r=>r.algoStatus==='NEW');
  if(path.endsWith('/order'))return regular.find(r=>String(r.orderId)===String(p.orderId));
  if(path.endsWith('/algoOrder'))return algos.find(r=>String(r.algoId)===String(p.algoId)||r.clientAlgoId===p.clientAlgoId);
  throw Error(path);},
  async post(_,p){assert.equal(state.pending.op,'create');writes.push(['POST',p.clientAlgoId]);return algo(p);},
  async del(_,p){writes.push(['DELETE',String(p.algoId)]);algos.find(r=>String(r.algoId)===String(p.algoId)).algoStatus='CANCELED';},
  async cancelAdoptedExit({id}){writes.push(['DELETE regular',id]);regular.find(r=>String(r.orderId)===String(id)).status='CANCELED';}};
 const s={api,dir,symbol,busy:true,async inspect(){return {symbol,dualSidePosition:false,positionSourcesAgree:true,positionBTC:qty,
  accountPositionBTC:qty,openOrders:(await api.get('/fapi/v1/openOrders',{symbol})).length,
  openAlgos:(await api.get('/fapi/v1/openAlgoOrders',{symbol})).length};}};
 const save=x=>{state=structuredClone(x);};
 const open=()=>{assert.equal(qty,10);};
 return {s,api,algo,limit,entry,plan,regular,algos,writes,save,getState:()=>state,
  run:()=>syncAdoptedExits(s,{entry,plan,state,save,verifyPosition:open}),
  tick:ms=>{now+=ms;},quantity:n=>{qty=n;}};
}
test('reuses only exact native exits, replaces incompatible protections after verification, leaves opening LIMIT intact',async t=>{
 const f=fixture(t),stop=f.algo(f.plan.stop,'my-native-SL'),tp=f.algo(f.plan.tps[0],'manual-target');
 const other=f.algo({...f.plan.tps[1],workingType:'MARK_PRICE'},'wrong-trigger-source');
 const old=f.limit(502,true),opening=f.limit(503,false);
 const legs=await f.run();assert.equal(legs.stop.id,String(stop.algoId));assert.equal(legs.tps[0].id,String(tp.algoId));
 const all=[legs.stop,...legs.tps];assert.deepEqual(all.map(l=>!!l.adopted),[true,true,false,false]);
 f.entry.adoption.exits=all.filter(l=>l.adopted).map(({role,id,clientId})=>({role,id,clientId}));
 assert.ok(all.every(leg=>recordedProtectionLeg(f.entry,leg)));assert.equal(recordedProtectionLeg(f.entry,{...legs.stop,id:'888'}),false);
 assert.equal(other.algoStatus,'CANCELED');assert.equal(old.status,'CANCELED');assert.equal(opening.status,'NEW');
 assert.deepEqual(f.writes.map(([op])=>op),['POST','POST','DELETE regular','DELETE']);
 const before=f.writes.length;assert.deepEqual(await f.run(),legs);assert.equal(f.writes.length,before);
});

test('confirmed guard STOP remains active while a conflicting old closePosition SL is removed',async t=>{
 const f=fixture(t);const old=f.algo({...f.plan.stop,triggerPrice:'4.00'},'my-old-stop');
 const post=f.api.post.bind(f.api),del=f.api.del.bind(f.api);
 f.api.post=async(path,p)=>{
  if(p.closePosition==='true'&&old.algoStatus==='NEW')throw Error('Binance POST /fapi/v1/algoOrder HTTP 400 (code -4130)');
  return post(path,p);};
 f.api.del=async(path,p)=>{
  if(String(p.algoId)===String(old.algoId))
   assert.ok(f.algos.some(a=>a.clientAlgoId.endsWith('-GSL')&&a.algoStatus==='NEW'&&a.reduceOnly));
  if(f.algos.find(a=>String(a.algoId)===String(p.algoId)).clientAlgoId.endsWith('-GSL'))
   assert.ok(f.algos.some(a=>a.clientAlgoId===f.plan.stop.clientAlgoId&&a.algoStatus==='NEW'));
  return del(path,p);};
 const legs=await f.run();assert.notEqual(legs.stop.clientId,old.clientAlgoId);
 assert.equal(f.algos.filter(a=>a.algoStatus==='NEW').length,4);
});
test('after lost submission acknowledgement, restart binds the same live order without another POST',async t=>{
 const f=fixture(t),post=f.api.post.bind(f.api);
 f.api.post=async(path,p)=>{await post(path,p);throw Error('lost ack');};
 await assert.rejects(f.run(),/lost ack/);assert.equal(f.getState().pending.role,'SL');
 f.api.post=post;const {stop}=await f.run();assert.equal(stop.id,String(f.algos[0].algoId));
 assert.equal(f.writes.filter(([,id])=>id===f.plan.stop.clientAlgoId).length,1);
});

test('lost cancel waits a full window and rechecks exact identity before retry; newly appearing orders survive',async t=>{
 const f=fixture(t),old=f.algo({...f.plan.tps[0],triggerPrice:'11'},'manual-TP');
 const del=f.api.del.bind(f.api);f.api.del=async()=>{f.writes.push(['LOST',String(old.algoId)]);throw Error('timeout');};
 await assert.rejects(f.run(),/timeout/);f.api.del=del;
 await assert.rejects(f.run(),/đợi Binance/);assert.equal(old.algoStatus,'NEW');
 f.tick(16000);await f.run();assert.equal(old.algoStatus,'CANCELED');
 const foreign=f.algo(f.plan.stop,'new-manual-exit');await assert.rejects(f.run(),/ngoài/);
 assert.equal(foreign.algoStatus,'NEW');
});

test('signed conflict of TP with an old reducing LIMIT frees old reservation with a verified SL only',async t=>{
 const f=fixture(t),old=f.limit(550,true),post=f.api.post.bind(f.api);
 f.api.post=async(path,p)=>{
  if(p.type==='TAKE_PROFIT_MARKET'&&old.status==='NEW')throw Error('Binance POST /fapi/v1/algoOrder HTTP 400 (code -2022)');
  return post(path,p);};
 await f.run();assert.deepEqual(f.writes.slice(0,2).map(([op])=>op),['POST','DELETE regular']);
 assert.equal(f.writes[0][1],f.plan.stop.clientAlgoId);
});
test('immediately-triggerable rejected SL returns its unchanged role and trigger to the position controller',async t=>{
 const f=fixture(t),old=f.algo({...f.plan.stop,triggerPrice:'3'},'old-stop');
 f.api.post=async()=>{throw Error('Binance POST /fapi/v1/algoOrder HTTP 400 (code -2021)');};
 await assert.rejects(f.run(),e=>e.code==='OCC_ADOPT_TRIGGER_REACHED'&&e.role==='SL'&&e.request===f.plan.stop);
 assert.equal(f.getState().pending,null);assert.equal(old.algoStatus,'NEW');
});
test('flat orphan cleanup never cancels an opening order; after it clears, only signed reducing exits are removed',async t=>{
 const f=fixture(t);f.quantity(0);const tp=f.algo(f.plan.tps[1],'external-tp'),sell=f.limit(121,true),buy=f.limit(122,false);
 let checks=0;const run=()=>cleanupFlatSymbolExits(f.s,{assertCurrent:()=>checks++});
 await assert.rejects(run(),/lệnh vào/);assert.deepEqual(f.writes,[]);
 buy.status='CANCELED';await run();assert.equal(tp.algoStatus,'CANCELED');assert.equal(sell.status,'CANCELED');assert.ok(checks>6);
 const total=f.writes.length;await run();assert.equal(f.writes.length,total);
});
test('a flat interrupted transfer cancels its captured group, leaving later manual protection alone',async t=>{
 const f=fixture(t);await f.run();const foreign=f.algo(f.plan.stop,'later');f.quantity(0);
 await cleanupAdoptedExits(f.s,{entry:f.entry,state:f.getState(),save:f.save,verifyFlat:async()=>assert.equal((await f.s.inspect()).positionBTC,0)});
 assert.equal(foreign.algoStatus,'NEW');assert.deepEqual(f.algos.filter(a=>a.algoStatus==='NEW'),[foreign]);
});

test('raw regular DELETE still rejects manual orders; the adoption-only transport rechecks reduceOnly on the signed order',async()=>{
 const symbol='BTCUSDT',calls=[];let reduceOnly=false;
 const api=new FuturesTransport({apiKey:'mock',apiSecret:'secret',environment:'production',productionConsent:'I_ACCEPT_LIVE_BTCUSDT',
  fetchFn:async(url,opts)=>{calls.push(opts.method);return {ok:true,json:async()=>({symbol,orderId:1,clientOrderId:'foreign',
   side:'SELL',positionSide:'BOTH',status:'NEW',reduceOnly})};}});
 await assert.rejects(api.del('/fapi/v1/order',{symbol,orderId:'1',origClientOrderId:'foreign'}),/exact OCC/);
 const cancel=()=>api.cancelAdoptedExit({symbol,id:'1',clientId:'foreign',side:'SELL'});
 await assert.rejects(cancel(),/trước|đổi/);assert.deepEqual(calls,['GET']);
 reduceOnly=true;await cancel();assert.deepEqual(calls,['GET','GET','DELETE']);
});

test('a one-lot or remaining adopted position may use TP3 only and keeps the terminal role',async t=>{
 const f=fixture(t);f.plan.tps.splice(0,2);f.plan.tps[0]={...f.plan.tps[0],quantity:'10'};
 const {stop,tps}=await f.run();assert.equal(stop.role,'SL');assert.deepEqual(tps.map(l=>[l.role,l.qty]),[['TP3',10]]);
});

test('removes stale opposing-side reduce-only protection only after the current position has every planned exit',async t=>{
 const f=fixture(t),old=f.algo({...f.plan.tps[0],side:'BUY'},'prior-short-tp');
 const del=f.api.del.bind(f.api);f.api.del=async(path,p)=>{
  assert.equal(f.algos.filter(a=>a.side==='SELL'&&a.algoStatus==='NEW').length,4);return del(path,p);};
 await f.run();assert.equal(old.algoStatus,'CANCELED');
});

test('an acquired trigger has disappeared but positionRisk still shows its old size: do not send a duplicate exit',async t=>{
 const f=fixture(t),prior=f.algo(f.plan.tps[0],'old-target');await f.run();
 prior.algoStatus='TRIGGERED';prior.actualOrderId='3827';const at=f.writes.length;
 await assert.rejects(f.run(),/đang kích hoạt|đã khớp/);assert.equal(f.writes.length,at);
});

test('when the newly verified SL disappears during cleanup the previous stop remains in place',async t=>{
 const f=fixture(t),old=f.algo({...f.plan.stop,workingType:'MARK_PRICE'},'old-stop'),get=f.api.get.bind(f.api);
 f.api.get=async(path,p)=>{
  if(path.endsWith('/algoOrder')&&String(p.algoId)===String(old.algoId)&&
    f.algos.some(r=>r.clientAlgoId===f.plan.tps[2].clientAlgoId)){
   f.algos.find(r=>r.clientAlgoId===f.plan.stop.clientAlgoId).algoStatus='CANCELED';
  }
  return get(path,p);};
 await assert.rejects(f.run(),/SL thay thế/);assert.equal(old.algoStatus,'NEW');
});
