import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrowserFutures} from '../futures-browser-service.mjs';
import {FuturesTransport} from '../futures-transport.mjs';

// Real service, transport validation and protection coordinator; only the HTTP
// boundary is replaced. These responses model independent exchange snapshots,
// so order FILLED can precede positionRisk/openOrders propagation.
export async function setup(t,{fillImmediately=false,failFirstOrderRead=false,riskLag=0,openOrderLag=0,holdOrderReadsAfterAck=false,allowMarketEntry=false}={}){
 const dir=mkdtempSync(join(tmpdir(),'occ-xau-reconcile-'));
 const state={entry:null,qty:0,algos:[],orders:new Map(),calls:[],nextId:26424241958,nextAlgo:28000000000,
  riskLag,openOrderLag,orderReadFailures:0,fillImmediately,failFirstOrderRead,holdOrderReadsAfterAck,allowMarketEntry,
  blockOrderReads:false,marketPrice:3656.55,entryPrice:3654.72,leverage:5,wallet:432.86,
  rejectClose:false,loseCloseAck:false,rejectStop:false,closeGate:null,onCloseSent:null};
 const fill=()=>{
  const o=state.entry;
  if(!o||o.status==='CANCELED')throw Error('No working mock LIMIT to fill');
  Object.assign(o,{status:'FILLED',executedQty:o.origQty,avgPrice:'3654.72',cumQuote:'997.73856'});
  state.qty=Number(o.origQty)*(o.side==='BUY'?1:-1);state.entryPrice=Number(o.avgPrice);
 };
 const fetchFn=async(url,options)=>{
  const parsed=new URL(url),path=parsed.pathname,method=options.method;
  const p=Object.fromEntries(new URLSearchParams(method==='POST'?options.body:parsed.search));
  const call={method,path,p};state.calls.push(call);
  let body;
  if(path==='/fapi/v1/time')body={serverTime:Date.now()};
  else if(path==='/fapi/v2/account')body={canTrade:true,totalWalletBalance:String(state.wallet),
   totalMarginBalance:String(state.wallet),totalUnrealizedProfit:'0.00000000',totalInitialMargin:state.qty?'199.547712':'0',
   assets:[{asset:'USDT',walletBalance:String(state.wallet),availableBalance:String(state.wallet-(state.qty?199.547712:0))}],
   positions:[{symbol:'BTCUSDT',positionSide:'BOTH',positionAmt:'0.000'},
    {symbol:'ETHUSDT',positionSide:'BOTH',positionAmt:'0.000'},
    {symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:state.qty.toFixed(3)}]};
  else if(path==='/fapi/v1/positionSide/dual')body={dualSidePosition:false};
  else if(path==='/fapi/v1/symbolConfig')body=[{symbol:'XAUUSDT',marginType:'ISOLATED',leverage:state.leverage,isAutoAddMargin:'false'}];
  else if(path==='/fapi/v3/positionRisk'){
   if(state.qty&&state.riskLag>0){state.riskLag--;body=[];}
   else body=state.qty?[{symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:state.qty.toFixed(3),
    entryPrice:String(state.entryPrice),breakEvenPrice:String(state.entryPrice),markPrice:String(state.marketPrice),
    unRealizedProfit:'0.07644000',liquidationPrice:'2934.12000000',marginAsset:'USDT',
    notional:'997.81500000',isolatedWallet:'199.54771200',updateTime:Date.now()}]:[];
  }else if(path==='/fapi/v1/openOrders'){
   if(state.entry?.status==='FILLED'&&state.openOrderLag>0){state.openOrderLag--;
    body=[{...state.entry,status:'NEW',executedQty:'0.000',avgPrice:'0.00000'}];}
   else body=state.entry&&['NEW','PARTIALLY_FILLED'].includes(state.entry.status)?[{...state.entry}]:[];
  }else if(path==='/fapi/v1/openAlgoOrders')body=state.algos.map(a=>({...a}));
  else if(path==='/fapi/v1/exchangeInfo')body={symbols:[{
   symbol:'XAUUSDT',contractType:'TRADIFI_PERPETUAL',status:'TRADING',quoteAsset:'USDT',marginAsset:'USDT',
   filters:[{filterType:'LOT_SIZE',stepSize:'0.001',minQty:'0.001',maxQty:'1000.000'},
    {filterType:'MARKET_LOT_SIZE',stepSize:'0.001',minQty:'0.001',maxQty:'1000.000'},
    {filterType:'PRICE_FILTER',tickSize:'0.01'},{filterType:'MIN_NOTIONAL',notional:'5'}]
  }]};
  else if(path==='/fapi/v1/ticker/price')body={symbol:'XAUUSDT',price:String(state.marketPrice),time:Date.now()};
  else if(path==='/fapi/v1/order'&&method==='POST'){
   if(p.type==='MARKET'&&p.reduceOnly==='true'&&state.rejectClose)
    return {ok:false,status:400,json:async()=>({code:-2010,msg:'Mock close rejected'})};
   const orderId=state.nextId++;
   const o={symbol:p.symbol,orderId,clientOrderId:p.newClientOrderId,price:p.price||'0.00',
    avgPrice:'0.00000',origQty:p.quantity,executedQty:'0.000',cumQuote:'0.00000',status:'NEW',
    timeInForce:p.timeInForce||'GTC',type:p.type,origType:p.type,reduceOnly:p.reduceOnly==='true',
    closePosition:false,side:p.side,positionSide:p.positionSide,stopPrice:'0.00',
    workingType:'CONTRACT_PRICE',priceProtect:false,priceMatch:'NONE',selfTradePreventionMode:'EXPIRE_MAKER',
    goodTillDate:Number(p.goodTillDate||0),time:Date.now(),updateTime:Date.now()};
   state.orders.set(String(orderId),o);
   if(p.type==='LIMIT'){
    state.entry=o;
    if(state.fillImmediately)fill();
    if(state.failFirstOrderRead)state.orderReadFailures=1;
    if(state.holdOrderReadsAfterAck)state.blockOrderReads=true;
   }else if(p.type==='MARKET'&&p.reduceOnly==='true'){
    state.qty=0;Object.assign(o,{status:'FILLED',executedQty:p.quantity,avgPrice:String(state.marketPrice)});
    state.onCloseSent?.();if(state.closeGate)await state.closeGate;
    if(state.loseCloseAck)throw Error('Simulated lost reduceOnly close ACK');
   }else if(p.type==='MARKET'&&state.allowMarketEntry){
    Object.assign(o,{status:'FILLED',executedQty:p.quantity,avgPrice:String(state.marketPrice)});
    state.entry=o;state.qty=Number(p.quantity)*(p.side==='BUY'?1:-1);state.entryPrice=state.marketPrice;
   }else throw Error('Unexpected new MARKET entry in LIMIT scenario');
   body={orderId,clientOrderId:o.clientOrderId,status:o.status};
  }else if(path==='/fapi/v1/order'&&method==='GET'){
   if(state.blockOrderReads)throw Error('Simulated unavailable order readback');
   if(state.orderReadFailures>0){state.orderReadFailures--;throw Error('Simulated transient query timeout');}
   const o=p.orderId?state.orders.get(p.orderId):[...state.orders.values()].find(o=>o.clientOrderId===p.origClientOrderId);
   if(!o)throw Error('Unknown mocked order');
   body={...o};
  }else if(path==='/fapi/v1/order'&&method==='DELETE'){
   assert.equal(p.orderId,String(state.entry.orderId));
   assert.equal(p.origClientOrderId,state.entry.clientOrderId);
   state.entry.status='CANCELED';body={...state.entry};
  }else if(path==='/fapi/v1/algoOrder'&&method==='POST'){
   if(p.type==='STOP_MARKET'&&state.rejectStop)
    return {ok:false,status:400,json:async()=>({code:-2021,msg:'Mock reversed STOP rejected'})};
   const algoId=state.nextAlgo++;
   const a={algoId,clientAlgoId:p.clientAlgoId,algoType:p.algoType,orderType:p.type,symbol:p.symbol,
    side:p.side,positionSide:p.positionSide,algoStatus:'NEW',triggerPrice:p.triggerPrice,
    quantity:p.quantity||'0.000',closePosition:p.closePosition==='true',reduceOnly:p.reduceOnly==='true',
    workingType:p.workingType,priceProtect:false,createTime:Date.now(),updateTime:Date.now()};
   state.algos.push(a);body={algoId,clientAlgoId:a.clientAlgoId};
  }else if(path==='/fapi/v1/algoOrder'&&method==='DELETE'){
   const index=state.algos.findIndex(a=>String(a.algoId)===p.algoId);
   assert.ok(index>=0,'Only an existing mocked Algo can be cancelled');
   state.algos.splice(index,1);body={code:200,msg:'success'};
  }else throw Error('Unexpected mock request '+method+' '+path);
  call.response=body;
  return {ok:true,status:200,json:async()=>body};
 };
 const api=new FuturesTransport({apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',fetchFn,
  environment:'production',productionConsent:'I_ACCEPT_LIVE_BTCUSDT',
  allowedSymbols:['XAUUSDT'],unifiedConsent:'OCC_UNIFIED_SYMBOL_EXECUTOR'});
 const s=new BrowserFutures({dataDir:dir,symbol:'XAUUSDT',transportFactory:()=>api,
  credentialVault:{exists:()=>false,load:()=>null,save:()=>{},delete:()=>{}}});
 t.after(()=>{api.close();rmSync(dir,{recursive:true,force:true});});
 await s.connect({apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',environment:'production'});
 s.saveConfig({marginUSDT:200,leverage:5,entryMode:'LIMIT_PULLBACK',limitBasis:'M15_CLOSE',limitWaitSeconds:90});
 await s.arm('CHAP NHAN BTC FUTURES',3656.55);
 return {s,state,fill,api};
}
