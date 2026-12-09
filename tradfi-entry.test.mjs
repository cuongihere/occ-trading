import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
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
    if(!pending)state.qty=Number(p.quantity)*(p.side==='BUY'?1:-1);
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
  async del(){throw Error('No cancellation expected in this test');}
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
const signal={id:'mock-xau-signal',side:'LONG',barTime:900000,
 candleClose:2000,crossPrice:1990,triggerPrice:1990};
for(const entryMode of ['MARKET','LIMIT_PULLBACK'])test(
 'XAU TradFi '+entryMode+' reaches the mocked exchange and verifies STOP before all TPs',async t=>{
 const {s,fx}=setup(t);
 await s.connect(credentials);
 s.saveConfig({marginUSDT:200,leverage:5,entryMode,limitBasis:'M15_CLOSE'});
 await s.arm('CHAP NHAN BTC FUTURES',2000);
 await s.signal(signal,true);
 const entries=fx.calls.filter(x=>x.method==='POST'&&x.path==='/fapi/v1/order');
 assert.equal(entries.length,1,s.error||'Expected one entry');
 assert.equal(entries[0].p.symbol,'XAUUSDT');
 assert.equal(entries[0].p.type,entryMode==='MARKET'?'MARKET':'LIMIT');
 assert.equal(entries[0].p.side,'BUY');
 assert.equal(entries[0].p.quantity,'0.5');
 assert.match(entries[0].p.newClientOrderId,/^OCCM-/);
 if(entryMode==='LIMIT_PULLBACK'){
  assert.equal(entries[0].p.timeInForce,'GTD');
  assert.equal(entries[0].p.price,'1999');
  assert.equal(fx.algos.length,0,'No assumed fill/protection while LIMIT is pending');
  assert.ok(s.pendingLimit);
  fx.fill(s.pendingLimit.orderId);
  await s.pollLimit();
  assert.equal(s.pendingLimit,null);
 }
 const protection=fx.calls.filter(x=>x.method==='POST'&&x.path==='/fapi/v1/algoOrder');
 assert.deepEqual(protection.map(x=>x.p.type),[
  'STOP_MARKET','TAKE_PROFIT_MARKET','TAKE_PROFIT_MARKET','TAKE_PROFIT_MARKET']);
 assert.ok(protection.every(x=>x.p.symbol==='XAUUSDT'));
 assert.equal(protection[0].p.closePosition,'true');
 assert.ok(protection.slice(1).every(x=>x.p.reduceOnly==='true'));
 assert.equal(s.halted,false,s.error);
 assert.equal(s.activeProtection.entry.symbol,'XAUUSDT');
 await s.signal(signal,true);
 assert.equal(fx.calls.filter(x=>x.method==='POST'&&x.path==='/fapi/v1/order').length,1,
  'A protected position must not create another entry');
});
for(const change of [{status:'BREAK'},{contractType:'CURRENT_QUARTER'}])test(
 'TradFi admission still blocks '+JSON.stringify(change)+' before an order',async t=>{
 const {s,fx}=setup(t);Object.assign(fx.state,change);
 await assert.rejects(s.connect(credentials),/Perpetual|perpetual/);
 assert.equal(s.armed,false);
 assert.equal(fx.calls.filter(x=>x.method==='POST').length,0);
});
