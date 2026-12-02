import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrowserFutures} from './futures-browser-service.mjs';

// Entirely in-memory exchange: tests exercise real inspect/preflight/protection
// code, but no HTTP transport is created and no Binance order can be sent.
function exchange(){
 const symbol='XAUUSDT',calls=[],orders=new Map(),algos=[];
 const state={qty:0,price:2000,nextOrder:101,nextAlgo:201,
  contractType:'TRADIFI_PERPETUAL',status:'TRADING'};
 const filters=[
  {filterType:'LOT_SIZE',stepSize:'.001',minQty:'.001',maxQty:'1000'},
  {filterType:'MARKET_LOT_SIZE',stepSize:'.001',minQty:'.001',maxQty:'1000'},
  {filterType:'PRICE_FILTER',tickSize:'.1'},
  {filterType:'MIN_NOTIONAL',notional:'5'}
 ];
 const api={key:'mock-tradfi-key',secret:'mock-tradfi-secret',close(){},async syncClock(){},
  async get(path,p={}){
   calls.push({method:'GET',path,p});
   if(path==='/fapi/v2/account')return {canTrade:true,assets:[
    {asset:'USDT',availableBalance:'1000',walletBalance:'1000'}
   ],positions:[{symbol,positionSide:'BOTH',positionAmt:String(state.qty)}]};
   if(path==='/fapi/v1/positionSide/dual')return {dualSidePosition:false};
   if(path==='/fapi/v1/symbolConfig')return [{symbol,marginType:'ISOLATED',leverage:5}];
   if(path==='/fapi/v3/positionRisk')return state.qty?[{
    symbol,positionSide:'BOTH',positionAmt:String(state.qty),
    entryPrice:String(state.price),markPrice:String(state.price),unRealizedProfit:'0'
   }]:[];
   if(path==='/fapi/v1/openOrders')return [...orders.values()]
    .filter(o=>['NEW','PARTIALLY_FILLED'].includes(o.status)).map(o=>({...o}));
   if(path==='/fapi/v1/openAlgoOrders')return algos.map(o=>({...o}));
   if(path==='/fapi/v1/exchangeInfo')return {symbols:[{
    symbol,contractType:state.contractType,status:state.status,
    quoteAsset:'USDT',marginAsset:'USDT',filters
   }]};
   if(path==='/fapi/v1/ticker/price')return {symbol,price:'2000'};
   if(path==='/fapi/v1/order')return {...orders.get(String(p.orderId))};
   throw Error('Unexpected mocked GET '+path);
  },
  async post(path,p={}){
   calls.push({method:'POST',path,p});
   if(path==='/fapi/v1/order'){
    const pending=p.type==='LIMIT',orderId=state.nextOrder++;
    const order={orderId,symbol,side:p.side,positionSide:p.positionSide,
     status:pending?'NEW':'FILLED',type:p.type,timeInForce:p.timeInForce,
     avgPrice:pending?'0':'2000',price:p.price||'0',origQty:p.quantity,
     executedQty:pending?'0':p.quantity,clientOrderId:p.newClientOrderId,
     reduceOnly:p.reduceOnly==='true'};
    orders.set(String(orderId),order);
    if(!pending)state.qty=p.reduceOnly==='true'?0:Number(p.quantity)*(p.side==='BUY'?1:-1);
    return {orderId,status:order.status,clientOrderId:order.clientOrderId};
   }
   if(path==='/fapi/v1/algoOrder'){
    const algoId=state.nextAlgo++;
    algos.push({algoId,symbol,side:p.side,positionSide:p.positionSide,
     clientAlgoId:p.clientAlgoId,algoStatus:'NEW',orderType:p.type,
     triggerPrice:p.triggerPrice,closePosition:p.closePosition==='true',
     reduceOnly:p.reduceOnly==='true',quantity:p.quantity});
    return {algoId,clientAlgoId:p.clientAlgoId};
   }
   throw Error('Unexpected mocked POST '+path);
  },
  async del(path,p){
   calls.push({method:'DELETE',path,p});
   if(path!=='/fapi/v1/algoOrder')throw Error('Unexpected mocked DELETE '+path);
   const index=algos.findIndex(a=>String(a.algoId)===String(p.algoId));
   if(index<0)throw Error('Cannot cancel an unknown Algo');
   algos.splice(index,1);return {};
  }
 };
 return {api,calls,state,orders,algos,fill(orderId){
  const order=orders.get(String(orderId));
  order.status='FILLED';order.executedQty=order.origQty;order.avgPrice=order.price;
  state.qty=Number(order.executedQty)*(order.side==='BUY'?1:-1);
  state.price=Number(order.avgPrice);
 }};
}
function setup(t){
 const dir=mkdtempSync(join(tmpdir(),'occ-tradfi-entry-')),fx=exchange();
 const s=new BrowserFutures({dataDir:dir,symbol:'XAUUSDT',
  credentialVault:{exists:()=>false,load:()=>null,save:()=>{},delete:()=>{}},
  transportFactory:()=>fx.api});
 t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true});});
 return {s,fx};
}
const credentials={apiKey:'mock-tradfi-key',apiSecret:'mock-tradfi-secret',environment:'production'};
const freshSignal=()=>({id:'mock-dispatch-signal',symbol:'XAUUSDT',side:'LONG',barTime:900000,
 time:Date.now(),observedAt:Date.now(),eligible:true,candleClose:2000,crossPrice:1990,triggerPrice:1990});
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const posts=fx=>fx.calls.filter(c=>c.method==='POST');
const quote=()=>({symbol:'XAUUSDT',lastPrice:2000,lastReceivedAt:Date.now(),live:true});
async function armed(t,entryMode){
 const {s,fx}=setup(t);
 await s.connect(credentials);
 s.saveConfig({marginUSDT:200,leverage:5,entryMode,limitBasis:'M15_CLOSE'});
 await s.arm('CHAP NHAN BTC FUTURES',2000);
 return {s,fx};
}
function pauseRead(fx,number){
 const reached=deferred(),resume=deferred(),get=fx.api.get;
 let reads=0;
 fx.api.get=async(path,p)=>{
  if(path==='/fapi/v1/exchangeInfo'&&++reads===number){reached.resolve();await resume.promise;}
  return get(path,p);
 };
 return {reached:reached.promise,resume:resume.resolve};
}
for(const entryMode of ['MARKET','LIMIT_PULLBACK'])for(const reason of [
 'AUTO OFF','feed disconnected','signal expired'
])test(entryMode+' rechecks dispatch eligibility after async reads: '+reason,{timeout:5000},async t=>{
 const {s,fx}=await armed(t,entryMode);
 // MARKET waits in inspect; LIMIT waits in its later exchangeInfo read, after
 // inspect and any initial guard check have already completed.
 const hold=pauseRead(fx,entryMode==='MARKET'?1:2);
 let invalid=null;
 const guard=()=>{if(invalid)throw Error('Dispatch cancelled: '+invalid);};
 const execution=s.signal(freshSignal(),true,quote,guard);
 await hold.reached;
 invalid=reason;
 if(reason==='AUTO OFF')s.disarm();
 hold.resume();await execution;
 assert.equal(posts(fx).length,0,'A rejected final check must not submit Entry or SL/TP');
 assert.equal(s.halted,false,'A pre-submission cancellation must not imply unknown execution');
 assert.equal(s.pendingLimit,null);
 assert.equal(s.activeProtection,null);
 assert.equal(existsSync(s.intentPath),false,'No ENTRY/LIMIT sending intent before the last guard');
 assert.equal(s.busy,false);
 assert.match(s.error,new RegExp(reason==='AUTO OFF'?'AUTO|Auto':reason));
});
for(const entryMode of ['MARKET','LIMIT_PULLBACK'])test(
 entryMode+' completes protection after an accepted entry even if AUTO/feed eligibility changes',async t=>{
 const {s,fx}=await armed(t,entryMode);
 let invalid=false,guardCalls=0;
 const guard=()=>{guardCalls++;if(invalid)throw Error('Dispatch is no longer eligible');};
 const post=fx.api.post;
 fx.api.post=async(path,p)=>{
  const ack=await post(path,p);
  if(path==='/fapi/v1/order'){
   if(p.type==='LIMIT')fx.fill(ack.orderId);
   invalid=true;s.disarm();
  }
  return ack;
 };
 await s.signal(freshSignal(),true,quote,guard);
 assert.ok(guardCalls>=1,'Entry must have passed the final guard');
 assert.deepEqual(posts(fx).map(c=>c.path),[
  '/fapi/v1/order','/fapi/v1/algoOrder','/fapi/v1/algoOrder','/fapi/v1/algoOrder','/fapi/v1/algoOrder'
 ]);
 assert.equal(posts(fx)[1].p.type,'STOP_MARKET');
 assert.equal(posts(fx)[1].p.closePosition,'true');
 assert.equal(s.armed,false);
 assert.equal(s.halted,false,s.error);
 assert.equal(s.pendingLimit,null);
 assert.equal(s.activeProtection?.entry?.symbol,'XAUUSDT');
 assert.equal(s.activeProtection?.tps?.length,3);
});
test('OFF cancels a pending arm after its asynchronous exchange inspection',{timeout:5000},async t=>{
 const {s,fx}=setup(t);
 await s.connect(credentials);
 s.saveConfig({marginUSDT:200,leverage:5});
 const hold=pauseRead(fx,1);
 const arming=s.arm('CHAP NHAN BTC FUTURES',2000);
 await hold.reached;
 s.disarm();hold.resume();
 await assert.rejects(arming,/AUTO.*tắt|AUTO.*OFF/i);
 assert.equal(s.armed,false);
 assert.equal(s.busy,false);
 assert.equal(s.halted,false);
 assert.equal(posts(fx).length,0);
});
test('OFF after reverse settlement keeps verified FLAT and never submits the opposite entry',{timeout:5000},async t=>{
 const {s,fx}=await armed(t,'MARKET');
 await s.signal(freshSignal(),true,quote);
 assert.equal(s.activeProtection?.entry.side,'LONG');
 s.setReverseOnSignal(true);
 const reached=deferred(),resume=deferred();
 const preflight=s.preflightReverseEntryAfterFlat.bind(s);
 s.preflightReverseEntryAfterFlat=async args=>{
  // Preserve the real balance/lot/protection preflight, then interleave the
  // operator's OFF before its resolved plan is consumed by the entry sender.
  const result=await preflight(args);
  reached.resolve();await resume.promise;return result;
 };
 const reversing=s.signal({...freshSignal(),id:'reverse-off',side:'SHORT',barTime:1800000},true,quote);
 await reached.promise;
 assert.equal(fx.state.qty,0,'The existing position must already be verified FLAT');
 assert.equal(fx.algos.length,0,'Only the former position\'s owned SL/TP were removed');
 s.disarm();resume.resolve();await reversing;
 const orders=posts(fx).filter(c=>c.path==='/fapi/v1/order');
 assert.equal(orders.length,2,'Only the initial LONG and its reduceOnly close are permitted');
 assert.equal(orders[0].p.side,'BUY');
 assert.equal(orders[1].p.side,'SELL');
 assert.equal(orders[1].p.reduceOnly,'true');
 assert.equal(s.armed,false);
 assert.equal(s.halted,false,s.error);
 assert.equal(s.activeProtection,null);
 assert.equal(s.lastReversal?.stage,'CANCELLED_BY_OPERATOR');
 assert.ok(s.events.some(e=>e.type==='REVERSE_STOPPED'));
});
