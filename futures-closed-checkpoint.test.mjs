import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync,unlinkSync} from 'node:fs';
import {BrowserFutures} from './futures-browser-service.mjs';
import {FuturesTransport} from './futures-transport.mjs';
import {setup} from './test-support/xau-exchange.mjs';

const read=path=>existsSync(path)?JSON.parse(readFileSync(path,'utf8')):null;
const creds={apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',environment:'production'};

// Create a genuine protected XAU LIMIT, then lose the response to a real
// service-issued manual close. All exchange calls use the fixture's HTTP mock.
async function interruptedManualClose(t){
 const fx=await setup(t,{fillImmediately:true});
 await fx.s.signal({id:'protected-xau',symbol:'XAUUSDT',side:'LONG',barTime:900000,
  crossPrice:3654.72,candleClose:3656.55,triggerPrice:3654.72},true);
 const entry=fx.s.activeProtection.entry,oldAlgos=structuredClone(fx.state.algos);
 fx.s.disarm();fx.state.loseCloseAck=true;
 await assert.rejects(fx.s.manualMarketExit({role:'ALL',confirmation:'XAC NHAN ALL XAUUSDT',
  expectedEntryOrderId:entry.orderId,expectedRemainingBTC:entry.qty}));
 const intent=read(fx.s.intentPath);
 assert.equal(intent.phase,'MANUAL_MARKET_SENDING');assert.equal(fx.state.qty,0);
 assert.equal(read(fx.s.protectionPath).phase,'PROTECTED');assert.equal(fx.s.halted,true);
 const close=[...fx.state.orders.values()].find(order=>order.clientOrderId===intent.closeId);
 assert.equal(close.status,'FILLED');assert.equal(close.reduceOnly,true);
 // Binance (or the operator) has already retired the old protective orders.
 fx.state.algos.length=0;
 return {...fx,entry,intent,close,oldAlgos,start:fx.state.calls.length};
}

async function restart(t,fx){
 const s=new BrowserFutures({dataDir:fx.s.dir,symbol:'XAUUSDT',
  credentialVault:{exists:()=>false,load:()=>null,save(){},delete(){}},
  transportFactory:options=>new FuturesTransport({...options,fetchFn:fx.api.fetchFn})});
 t.after(()=>s.api?.close());
 assert.equal(s.halted,true);assert.equal(s.armed,false);assert.equal(s.previousProtection.phase,'PROTECTED');
 await s.connect({...creds,remember:null});
 assert.equal(s.halted,true,'Only an explicit recovery may finalize this record');
 return s;
}
function assertReadsOnly(fx){
 const writes=fx.state.calls.slice(fx.start).filter(call=>call.method!=='GET');
 assert.deepEqual(writes,[],'Reconciliation must not place an entry, close, or delete an order');
}
async function assertBlocked(s,fx){
 const intent=read(s.intentPath),checkpoint=read(s.protectionPath);
 await assert.rejects(s.checkBinanceAndReconcile());
 assert.equal(s.armed,false);assert.equal(s.halted,true);assert.equal(s.busy,false);
 assert.deepEqual(read(s.intentPath),intent);assert.deepEqual(read(s.protectionPath),checkpoint);
 assertReadsOnly(fx);
}
async function assertRecovers(s,fx){
 await s.checkBinanceAndReconcile();
 assert.equal(read(s.protectionPath).phase,'IDLE');assert.equal(read(s.intentPath).phase,'CLEARED');
 assert.equal(s.armed,false);assert.equal(s.halted,false);assert.equal(s.activeProtection,null);
 assert.equal(s.previousProtection,null);assert.equal(s.recoveryStatus,'recovered');assertReadsOnly(fx);
}

test('A lost manual-close response is recoverable in-session from its signed matching terminal XAU order',async t=>{
 const fx=await interruptedManualClose(t);
 await assertRecovers(fx.s,fx);
 const reads=fx.state.calls.slice(fx.start).filter(c=>c.path==='/fapi/v1/order'&&c.p.signature);
 assert.ok(reads.some(c=>String(c.p.orderId)===String(fx.entry.orderId)&&c.response.clientOrderId===fx.entry.clientPrefix));
 assert.ok(reads.some(c=>c.p.origClientOrderId===fx.intent.closeId&&c.response.orderId===fx.close.orderId));
});

for(const [label,change] of [
 ['close still pending',fx=>Object.assign(fx.close,{status:'NEW',executedQty:'0.000'})],
 ['close is an opening MARKET',fx=>{fx.close.reduceOnly=false;}],
 ['close belongs to another symbol',fx=>{fx.close.symbol='BTCUSDT';}],
 ['close quantity differs from the saved request',fx=>{fx.close.origQty=fx.close.executedQty='0.010';}],
 ['simultaneous working ordinary order',fx=>{fx.state.openOrderLag=10;}],
 ['one old owned stop still resting',fx=>{fx.state.algos.push(fx.oldAlgos[0]);}],
 ['historical original order belongs to another client',fx=>{fx.state.entry.clientOrderId='outside-occ';}],
 ['unrecognized pending write',fx=>fx.s.saveIntent({...fx.intent,phase:'UNKNOWN_WRITE_SENDING'})],
 ['original order ID in manual intent differs',fx=>fx.s.saveIntent({...fx.intent,oldEntryId:'999'})]
])test('Restart retains manual-close evidence when '+label,async t=>{
 const fx=await interruptedManualClose(t);change(fx);
 const s=await restart(t,fx);
 await assertBlocked(s,fx);
});

for(const phase of ['CLEARED','missing'])test('Completed protection recovers read-only on restart with '+phase+' intent',async t=>{
 const fx=await interruptedManualClose(t);
 if(phase==='CLEARED')fx.s.saveIntent({phase:'CLEARED',at:Date.now()});
 else unlinkSync(fx.s.intentPath);
 const s=await restart(t,fx);
 await assertRecovers(s,fx);
 assert.ok(fx.state.calls.slice(fx.start).some(c=>c.path==='/fapi/v1/order'&&c.p.signature&&
  String(c.p.orderId)===String(fx.entry.orderId)&&c.response.clientOrderId===fx.entry.clientPrefix));
 await assertRecovers(s,fx);
});

for(const [phase,role,status,foreign] of [
 ['MANUAL_ALGO_CLEARING','ALL','EXPIRED',false],
 ['MANUAL_TP_CANCEL_SENDING','TP1','CANCELED',false],
 ['MANUAL_TP_CANCEL_SENDING','TP1','TRIGGERING',false],
 ['MANUAL_ALGO_CLEARING','ALL','CANCELED',true]
])test(phase+' verifies '+status+' '+(foreign?'foreign':'owned')+' Algo history',async t=>{
 const fx=await interruptedManualClose(t),cancelOnly=phase==='MANUAL_TP_CANCEL_SENDING';
 const leg=fx.oldAlgos.find(row=>row.clientAlgoId.endsWith(cancelOnly?'-TP1':'-SL'));
 const stored={phase,role,oldClientId:fx.entry.clientPrefix,removingAlgoId:String(leg.algoId),
  closeId:cancelOnly?'OCCM-99999999999999':fx.intent.closeId,at:Date.now()};
 if(cancelOnly)Object.assign(stored,{oldEntryId:fx.entry.orderId,quantity:Number(leg.quantity)});
 fx.s.saveIntent(stored);
 const fetchFn=fx.api.fetchFn;
 fx.api.fetchFn=async(url,options)=>{
  const parsed=new URL(url);
  if(options.method!=='GET'||parsed.pathname!=='/fapi/v1/algoOrder')return fetchFn(url,options);
  const p=Object.fromEntries(parsed.searchParams);
  assert.equal(p.symbol,'XAUUSDT');assert.equal(p.algoId,String(leg.algoId));assert.ok(p.signature);
  const row={...leg,algoStatus:status,clientAlgoId:foreign?'manual-foreign-stop':leg.clientAlgoId};
  fx.state.calls.push({method:'GET',path:parsed.pathname,p,response:row});
  return {ok:true,status:200,json:async()=>row};
 };
 const s=await restart(t,fx);
 if(foreign||status==='TRIGGERING')await assertBlocked(s,fx);
 else await assertRecovers(s,fx);
 const reads=fx.state.calls.slice(fx.start);
 assert.ok(reads.some(c=>c.path==='/fapi/v1/algoOrder'&&c.p.algoId===String(leg.algoId)));
 assert.equal(reads.some(c=>c.path==='/fapi/v1/order'&&c.p.origClientOrderId===stored.closeId),!cancelOnly);
});

for(const correct of [true,false])test('Emergency recovery compares '+(correct?'matching':'mismatched')+' signed close order ID',async t=>{
 const fx=await interruptedManualClose(t);
 fx.s.saveIntent({phase:'EMERGENCY_CLOSED',clientId:fx.entry.clientPrefix,orderId:fx.entry.orderId,
  closeId:fx.intent.closeId,closeOrderId:correct?String(fx.close.orderId):'9922',qty:fx.entry.qty});
 const s=await restart(t,fx);
 if(correct)await assertRecovers(s,fx);else await assertBlocked(s,fx);
 assert.ok(fx.state.calls.slice(fx.start).some(c=>c.path==='/fapi/v1/order'&&c.p.signature&&
  c.p.origClientOrderId===fx.intent.closeId&&c.response.reduceOnly===true));
});

test('Interrupted protection repair can finalize its completed own Algo group after external closure',async t=>{
 const fx=await interruptedManualClose(t);
 fx.s.saveIntent({phase:'PROTECTION_REPAIR_START',clientId:fx.entry.clientPrefix,orderId:fx.entry.orderId,
  algoPrefix:fx.entry.algoPrefix||fx.entry.clientPrefix,side:fx.entry.side,qty:fx.entry.qty,entryPrice:fx.entry.entryPrice});
 await assertRecovers(await restart(t,fx),fx);
});
