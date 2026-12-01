import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setup} from './test-support/xau-exchange.mjs';
import {BrowserFutures} from './futures-browser-service.mjs';
import {FuturesTransport} from './futures-transport.mjs';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';

const credentials={apiKey:'mock-xau-key',apiSecret:'mock-xau-secret'};
const vault=()=>({exists:()=>true,load:()=>({...credentials}),save(){},delete(){}});
const writes=state=>state.calls.filter(c=>c.method==='POST'||c.method==='DELETE');
async function externallyClosed(t){
 const fx=await setup(t,{failFirstOrderRead:true,holdOrderReadsAfterAck:true});
 await fx.s.signal({id:'xau-external-stop',symbol:'XAUUSDT',side:'LONG',barTime:900000,
  candleClose:3656.55,crossPrice:3654.72,triggerPrice:3654.72},true);
 assert.ok(fx.s.pendingLimit);assert.equal(fx.s.armed,false);
 fx.state.blockOrderReads=false;fx.state.orderReadFailures=0;
 fx.fill();
 // An external exchange SL closed the position. OCC's entry order remains
 // truthfully FILLED; no fake OCC exit or realized PnL is manufactured.
 fx.state.qty=0;
 return {...fx,orderId:fx.s.pendingLimit.orderId,writeCount:writes(fx.state).length};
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
function assertNoNewWrites(fx){
 assert.equal(writes(fx.state).length,fx.writeCount,'Explicit FLAT reconciliation must be read-only on Binance');
}
function assertRecovered(fx,service=fx.s){
 assert.equal(service.pendingLimit,null);
 assert.equal(service.halted,false,service.error);
 assert.equal(service.armed,false,'Clearing stale state must not enable trading');
 assert.equal(service.activeProtection,null);assert.equal(service.previousProtection,null);
 assert.equal(service.error,null);assert.equal(service.recoveryStatus,'recovered');
 assert.equal(JSON.parse(readFileSync(service.intentPath,'utf8')).phase,'CLEARED');
 assert.equal(new ProtectionCheckpoint(service.protectionPath).load().phase,'IDLE');
 assertNoNewWrites(fx);
}
async function assertBlocked(fx){
 await assert.rejects(fx.s.checkBinanceAndReconcile());
 assert.equal(fx.s.pendingLimit?.orderId,fx.orderId,'Unverified state must retain the exact pending order');
 assert.equal(fx.s.halted,true);assert.equal(fx.s.armed,false);
 assert.notEqual(JSON.parse(readFileSync(fx.s.intentPath,'utf8')).phase,'CLEARED');
 assertNoNewWrites(fx);
}
for(const form of ['empty V3','explicit zero V3'])test(
 'Explicit XAU recovery clears filled LIMIT already externally closed with '+form,async t=>{
 const fx=await externallyClosed(t);
 if(form==='explicit zero V3')replaceRead(fx,'/fapi/v3/positionRisk',()=>[
  {symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:'0.000',entryPrice:'0.00000'}]);
 await fx.s.checkBinanceAndReconcile();assertRecovered(fx);
 const next=new BrowserFutures({dataDir:fx.s.dir,symbol:'XAUUSDT',credentialVault:vault()});
 assert.equal(next.pendingLimit,null);assert.equal(next.halted,false);assert.equal(next.armed,false);
});
test('Background polling does not infer external closure from empty V3 and clear a filled LIMIT',async t=>{
 const fx=await externallyClosed(t);await fx.s.pollLimit();
 assert.equal(fx.s.pendingLimit?.orderId,fx.orderId);
 assert.equal(fx.s.halted,true);assert.equal(fx.s.armed,false);assertNoNewWrites(fx);
});
test('Persisted XAU filled pending LIMIT recovers after restart with the same verified account, AUTO remains OFF',async t=>{
 const fx=await externallyClosed(t);
 const restored=new BrowserFutures({dataDir:fx.s.dir,symbol:'XAUUSDT',credentialVault:vault(),
  transportFactory:options=>new FuturesTransport({...options,fetchFn:fx.api.fetchFn})});
 t.after(()=>restored.api?.close());
 assert.equal(restored.pendingLimit?.orderId,fx.orderId);assert.equal(restored.halted,true);
 await restored.connect({...credentials,environment:'production',remember:null});
 assert.equal(restored.armed,false);
 assert.equal(restored.pendingLimit?.orderId,fx.orderId,'Reconnect alone must not infer a completed external exit');
 await restored.checkBinanceAndReconcile();assertRecovered(fx,restored);
});
for(const kind of ['missing','nonzero','not numeric','blank','null','wrong side','duplicate'])test(
 'Empty XAU V3 with '+kind+' account position cannot clear pending state',async t=>{
 const fx=await externallyClosed(t);
 replaceRead(fx,'/fapi/v2/account',body=>{
  const other=body.positions.filter(p=>p.symbol!=='XAUUSDT');
  const row={symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:'0.000'};
  const own=kind==='missing'?[]:kind==='duplicate'?[row,{...row}]:[
   {...row,...(kind==='nonzero'?{positionAmt:'0.001'}:kind==='not numeric'?{positionAmt:'invalid'}:
    kind==='blank'?{positionAmt:'   '}:kind==='null'?{positionAmt:null}:
    kind==='wrong side'?{positionSide:'LONG'}:{})}];
  return {...body,positions:[...other,...own]};
 });
 await assertBlocked(fx);
});
for(const qty of [.1,-.1])test('Residual XAU position '+qty+' is neither cleared nor force-closed during external-exit recovery',async t=>{
 const fx=await externallyClosed(t);fx.state.qty=qty;
 await assertBlocked(fx);assert.equal(fx.state.qty,qty);
});
for(const owner of ['OCC','foreign'])test('Remaining '+owner+' XAU Algo prevents external-exit clearing and is untouched',async t=>{
 const fx=await externallyClosed(t);
 const algo={symbol:'XAUUSDT',algoId:28000000100,positionSide:'BOTH',side:'SELL',
  clientAlgoId:owner==='OCC'?fx.s.pendingLimit.clientId+'-SL':'MANUAL-SL',
  orderType:'STOP_MARKET',algoStatus:'NEW',closePosition:true,triggerPrice:'3618.17'};
 fx.state.algos.push(algo);
 await assertBlocked(fx);assert.deepEqual(fx.state.algos,[algo]);
});
test('A filled order with mismatching client identity cannot be cleared even when XAU is FLAT',async t=>{
 const fx=await externallyClosed(t);fx.state.entry.clientOrderId='FOREIGN-ENTRY';
 await assertBlocked(fx);
});
test('A position appearing in the second independent signed account verification prevents clearing',async t=>{
 const fx=await externallyClosed(t);let accountReads=0;
 replaceRead(fx,'/fapi/v2/account',body=>{
  accountReads++;
  return {...body,positions:body.positions.map(row=>row.symbol==='XAUUSDT'&&accountReads>=3?
   {...row,positionAmt:'0.001'}:row)};
 });
 await assertBlocked(fx);assert.ok(accountReads>=3,'Initial inspect plus both independent checks must run');
});
test('In-flight XAU protection checkpoint prevents external-exit reset without touching exchange orders',async t=>{
 const fx=await externallyClosed(t);
 new ProtectionCheckpoint(fx.s.protectionPath).save({phase:'SL_SENDING',entry:null,stop:null,tps:[],halted:true,
  inFlight:{role:'SL',clientAlgoId:fx.s.pendingLimit.clientId+'-SL',at:Date.now()}});
 await assertBlocked(fx);
 assert.equal(new ProtectionCheckpoint(fx.s.protectionPath).load().phase,'SL_SENDING');
});
test('An unresolved partial-fill close intent cannot be bypassed as an external XAU exit',async t=>{
 const fx=await externallyClosed(t);
 fx.s.saveIntent({...fx.s.pendingLimit,phase:'LIMIT_PARTIAL_CLOSE_SENDING',filledQty:.273,
  exitId:'OCCM-ffffffffffffff'});
 await assertBlocked(fx);
});
for(const row of [null,{symbol:'BTCUSDT',positionSide:'BOTH',positionAmt:'0.000'}])test(
 'Malformed or foreign scoped V3 row '+JSON.stringify(row)+' cannot confirm XAU FLAT',async t=>{
 const fx=await externallyClosed(t);
 replaceRead(fx,'/fapi/v3/positionRisk',()=>[row]);
 await assertBlocked(fx);
});
test('An outstanding XAU ordinary order prevents clearing and is never cancelled by external-exit recovery',async t=>{
 const fx=await externallyClosed(t);
 const other={symbol:'XAUUSDT',positionSide:'BOTH',orderId:26424241999,clientOrderId:'MANUAL-NEW',
  side:'BUY',type:'LIMIT',status:'NEW',origQty:'0.010',executedQty:'0.000',price:'3600.00'};
 replaceRead(fx,'/fapi/v1/openOrders',()=>[{...other}]);
 await assertBlocked(fx);
 assert.equal(fx.state.entry.status,'FILLED','The accepted historical entry must remain intact');
});
test('A terminal partially filled XAU LIMIT already externally closed clears without another reduceOnly close',async t=>{
 const fx=await externallyClosed(t);
 Object.assign(fx.state.entry,{status:'CANCELED',executedQty:'0.090',cumQuote:'328.92480'});
 await fx.s.checkBinanceAndReconcile();assertRecovered(fx);
 const event=fx.s.events.find(e=>e.type==='LIMIT_ALREADY_CLOSED');
 assert.equal(event?.executedQty,.09);
 assert.equal(event?.status,'CANCELED');
});
test('An unrelated BTC position does not block read-only clearing of a verified externally closed XAU position',async t=>{
 const fx=await externallyClosed(t);
 replaceRead(fx,'/fapi/v2/account',body=>({...body,positions:body.positions.map(row=>
  row.symbol==='BTCUSDT'?{...row,positionAmt:'0.001'}:row)}));
 await fx.s.checkBinanceAndReconcile();assertRecovered(fx);
});
test('Terminal entry status changing between independent checks keeps the XAU order pending',async t=>{
 const fx=await externallyClosed(t);let reads=0;
 replaceRead(fx,'/fapi/v1/order',body=>++reads>=3?{...body,status:'CANCELED'}:body);
 await assertBlocked(fx);
 assert.equal(reads,3,'The initial order and both independent terminal status checks must be read');
});
test('Repeating explicit reconciliation after verified external XAU closure never arms or sends new orders',async t=>{
 const fx=await externallyClosed(t);
 await fx.s.checkBinanceAndReconcile();assertRecovered(fx);
 await fx.s.checkBinanceAndReconcile();assertRecovered(fx);
 assert.equal(fx.s.events.filter(e=>e.type==='LIMIT_ALREADY_CLOSED').length,1,
  'Already cleared identity must not be adopted as another filled position');
});
