import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setup} from './test-support/xau-exchange.mjs';

const signal=side=>({id:'xau-occ-'+side,symbol:'XAUUSDT',side,
 barTime:side==='LONG'?900000:1800000,candleClose:3656.55,crossPrice:3654.72,triggerPrice:3654.72});
const quote=()=>({symbol:'XAUUSDT',live:true,lastPrice:3656.55,lastReceivedAt:Date.now()});
const mutations=calls=>calls.filter(c=>c.method==='POST'||c.method==='DELETE');
async function protectedLong(t){
 const fx=await setup(t,{allowMarketEntry:true});
 await fx.s.signal(signal('LONG'),true,quote);fx.fill();await fx.s.pollLimit();
 assert.equal(fx.s.activeProtection?.entry.symbol,'XAUUSDT',fx.s.error);
 assert.equal(fx.s.activeProtection.entry.side,'LONG');
 assert.equal(fx.state.qty,.273);
 return {...fx,start:fx.state.calls.length,oldAlgos:fx.state.algos.map(a=>({...a})),
  oldEntryId:fx.s.activeProtection.entry.orderId};
}
function assertLongPreserved(fx){
 assert.equal(fx.state.qty,.273);
 assert.equal(fx.s.activeProtection?.entry.orderId,fx.oldEntryId);
 assert.deepEqual(fx.state.algos,fx.oldAlgos);
 assert.deepEqual(mutations(fx.state.calls.slice(fx.start)),[]);
}
test('Protected XAU LIMIT LONG reverses on opposite OCC into MARKET SHORT, verified STOP before all TPs',async t=>{
 const fx=await protectedLong(t),{s,state}=fx;
 s.setReverseOnSignal(true);
 await s.signal(signal('SHORT'),true,quote);
 const calls=state.calls.slice(fx.start),writes=mutations(calls);
 assert.deepEqual(writes.map(c=>c.path),['/fapi/v1/order',
  '/fapi/v1/algoOrder','/fapi/v1/algoOrder','/fapi/v1/algoOrder','/fapi/v1/algoOrder',
  '/fapi/v1/order','/fapi/v1/algoOrder','/fapi/v1/algoOrder','/fapi/v1/algoOrder','/fapi/v1/algoOrder']);
 assert.equal(writes[0].p.type,'MARKET');assert.equal(writes[0].p.reduceOnly,'true');
 assert.equal(writes[0].p.side,'SELL');assert.equal(writes[0].p.quantity,'0.273');
 assert.deepEqual(writes.slice(1,5).map(c=>c.method),['DELETE','DELETE','DELETE','DELETE']);
 assert.deepEqual(writes.slice(1,5).map(c=>c.p.algoId).sort(),fx.oldAlgos.map(a=>String(a.algoId)).sort());
 assert.equal(writes[5].p.type,'MARKET');assert.equal(writes[5].p.side,'SELL');
 assert.equal(writes[5].p.reduceOnly,undefined);assert.equal(s.config.entryMode,'LIMIT_PULLBACK');
 assert.equal(writes[6].p.type,'STOP_MARKET');assert.equal(writes[6].p.side,'BUY');
 assert.equal(writes[6].p.closePosition,'true');
 assert.ok(writes.slice(7).every(c=>c.p.type==='TAKE_PROFIT_MARKET'&&c.p.reduceOnly==='true'));
 assert.ok(writes.every(c=>c.p.symbol==='XAUUSDT'));
 const closeAt=calls.indexOf(writes[0]),openAt=calls.indexOf(writes[5]);
 assert.ok(calls.slice(closeAt+1,openAt).some(c=>c.path==='/fapi/v3/positionRisk'&&c.response?.length===0),
  'Signed position read must confirm FLAT before opening SHORT');
 const stopAt=calls.indexOf(writes[6]),firstTpAt=calls.indexOf(writes[7]);
 assert.ok(calls.slice(stopAt+1,firstTpAt).some(c=>c.path==='/fapi/v1/openAlgoOrders'&&
  c.response?.some(a=>a.clientAlgoId===writes[6].p.clientAlgoId&&a.algoStatus==='NEW')),
  'STOP acknowledgement must be read back before any TP is submitted');
 assert.equal(state.qty,-.273);assert.equal(s.activeProtection?.entry.side,'SHORT');
 assert.equal(s.activeProtection?.entry.symbol,'XAUUSDT');assert.equal(s.halted,false,s.error);
});
test('XAU reversal OFF preserves the filled LIMIT position and all protections',async t=>{
 const fx=await protectedLong(t);await fx.s.signal(signal('SHORT'),true,quote);assertLongPreserved(fx);
});
test('XAU same-direction OCC with reversal ON never adds or closes a position',async t=>{
 const fx=await protectedLong(t);fx.s.setReverseOnSignal(true);
 await fx.s.signal(signal('LONG'),true,quote);assertLongPreserved(fx);
});
test('XAU stale quote prevents reversal before touching the existing STOP/TP',async t=>{
 const fx=await protectedLong(t);fx.s.setReverseOnSignal(true);
 await fx.s.signal(signal('SHORT'),true,()=>({...quote(),lastReceivedAt:Date.now()-6000}));
 assertLongPreserved(fx);assert.match(fx.s.error,/quá hạn/);
});
for(const condition of ['leverage mismatch','insufficient balance'])test(
 'XAU '+condition+' preserves the old position instead of closing before failed re-entry',async t=>{
 const fx=await protectedLong(t);fx.s.setReverseOnSignal(true);
 if(condition==='leverage mismatch')fx.state.leverage=10;else fx.state.wallet=100;
 await fx.s.signal(signal('SHORT'),true,quote);assertLongPreserved(fx);
});
test('XAU unowned Algo prevents reversal and is never cancelled',async t=>{
 const fx=await protectedLong(t);fx.s.setReverseOnSignal(true);
 const unknown={...fx.oldAlgos[0],algoId:99999999999,clientAlgoId:'MANUAL-UNOWNED'};
 fx.state.algos.push(unknown);
 await fx.s.signal(signal('SHORT'),true,quote);
 assert.equal(fx.state.qty,.273);assert.equal(fx.s.activeProtection.entry.orderId,fx.oldEntryId);
 assert.deepEqual(fx.state.algos,[...fx.oldAlgos,unknown]);
 assert.deepEqual(mutations(fx.state.calls.slice(fx.start)),[]);
 assert.equal(fx.s.halted,true);
});
for(const mode of ['rejected','lost ACK'])test(
 'XAU reverse close '+mode+' blocks opposite entry and never retries the close',async t=>{
 const fx=await protectedLong(t);fx.s.setReverseOnSignal(true);
 if(mode==='rejected')fx.state.rejectClose=true;else fx.state.loseCloseAck=true;
 await fx.s.signal(signal('SHORT'),true,quote);
 await fx.s.signal(signal('SHORT'),true,quote);
 const writes=mutations(fx.state.calls.slice(fx.start));
 assert.equal(writes.length,1);
 assert.equal(writes[0].path,'/fapi/v1/order');assert.equal(writes[0].p.reduceOnly,'true');
 assert.equal(writes[0].p.symbol,'XAUUSDT');
 assert.equal(fx.state.qty,mode==='rejected'?.273:0);
 assert.deepEqual(fx.state.algos,fx.oldAlgos,'Do not delete existing protection after unknown close outcome');
 assert.equal(fx.s.halted,true);
});
test('XAU AUTO OFF during reverse close permits verified cleanup but never opens SHORT',{timeout:5000},async t=>{
 const fx=await protectedLong(t);fx.s.setReverseOnSignal(true);
 let releaseClose,closeSent;
 fx.state.closeGate=new Promise(r=>{releaseClose=r;});
 const reached=new Promise(r=>{closeSent=r;});fx.state.onCloseSent=()=>closeSent();
 const reversing=fx.s.signal(signal('SHORT'),true,quote);
 await reached;fx.s.disarm();releaseClose();await reversing;
 const writes=mutations(fx.state.calls.slice(fx.start));
 assert.equal(writes.filter(c=>c.method==='POST').length,1);
 assert.equal(writes[0].p.reduceOnly,'true');
 assert.equal(writes.filter(c=>c.method==='DELETE').length,4);
 assert.equal(fx.state.qty,0);assert.equal(fx.state.algos.length,0);
 assert.equal(fx.s.activeProtection,null);assert.equal(fx.s.armed,false);
 assert.equal(fx.s.lastReversal?.stage,'CANCELLED_BY_OPERATOR');
});
test('XAU new opposite OCC signals reverse LONG to SHORT to LONG with one protection group',async t=>{
 const fx=await protectedLong(t),{s,state,api}=fx;
 s.setReverseOnSignal(true);
 const phases=[],post=api.post.bind(api);
 api.post=async(path,p)=>{
  if(path==='/fapi/v1/order'&&p.type==='MARKET'&&p.reduceOnly!=='true'){
   const checkpoint=JSON.parse(readFileSync(s.protectionPath,'utf8'));
   phases.push(checkpoint.phase);
   assert.equal(checkpoint.phase,'IDLE','The previous protection checkpoint must be cleared');
   assert.equal(state.qty,0,'Each new position opens only after the old one is FLAT');
   assert.equal(state.algos.length,0,'No old protection group remains when the next entry is sent');
  }
  return post(path,p);
 };
 const previousIds=new Set(fx.oldAlgos.map(a=>a.algoId));
 for(const [side,barTime,expectedQty] of [['SHORT',1800000,-.273],['LONG',2700000,.273]]){
  await s.signal({...signal(side),id:'xau-cycle-'+barTime,barTime},true,quote);
  assert.equal(s.halted,false,s.error);
  assert.equal(state.qty,expectedQty);
  assert.equal(s.activeProtection?.entry.side,side);
  assert.equal(state.algos.length,4);
  assert.ok(state.algos.every(a=>!previousIds.has(a.algoId)&&
   a.clientAlgoId.startsWith(s.activeProtection.entry.clientPrefix+'-')));
  for(const a of state.algos)previousIds.add(a.algoId);
  assert.equal(JSON.parse(readFileSync(s.protectionPath,'utf8')).phase,'PROTECTED');
 }
 assert.deepEqual(phases,['IDLE','IDLE']);
 const orders=state.calls.slice(fx.start).filter(c=>c.method==='POST'&&c.path==='/fapi/v1/order');
 assert.deepEqual(orders.map(c=>[c.p.side,c.p.reduceOnly||'false']),[
  ['SELL','true'],['SELL','false'],['BUY','true'],['BUY','false']]);
 assert.ok(orders.every(c=>c.p.symbol==='XAUUSDT'&&c.p.type==='MARKET'));
});
test('Rejected STOP on reversed XAU SHORT closes only that verified position once and remains HALTED',async t=>{
 const fx=await protectedLong(t),{s,state}=fx;
 s.setReverseOnSignal(true);state.rejectStop=true;
 await s.signal(signal('SHORT'),true,quote);
 const writes=mutations(state.calls.slice(fx.start));
 const orders=writes.filter(c=>c.path==='/fapi/v1/order'&&c.method==='POST');
 assert.deepEqual(orders.map(c=>[c.p.side,c.p.reduceOnly||'false']),[
  ['SELL','true'],['SELL','false'],['BUY','true']]);
 assert.ok(orders.every(c=>c.p.symbol==='XAUUSDT'&&c.p.type==='MARKET'&&c.p.quantity==='0.273'));
 assert.equal(writes.filter(c=>c.method==='POST'&&c.p.type==='STOP_MARKET').length,1);
 assert.equal(writes.filter(c=>c.method==='POST'&&c.p.type==='TAKE_PROFIT_MARKET').length,0);
 assert.equal(state.qty,0);assert.equal(state.algos.length,0);assert.equal(s.halted,true);
 assert.ok(s.events.some(e=>e.type==='EMERGENCY_CLOSED'&&e.message.includes('XAUUSDT')));
 const writeCount=mutations(state.calls).length;
 await s.signal({...signal('LONG'),barTime:2700000},true,quote);
 await assert.rejects(s.emergencyCloseIfUnprotected(),/đã được gửi|đã được|lần hai/);
 assert.equal(mutations(state.calls).length,writeCount,'Neither entry, STOP nor emergency close may be resent');
});
