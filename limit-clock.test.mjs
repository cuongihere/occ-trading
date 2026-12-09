import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrowserFutures} from './futures-browser-service.mjs';
import {FuturesTransport} from './futures-transport.mjs';

// Exercise the actual signed transport and local GTD validator. fetchFn is the
// only exchange boundary: no network, credentials or real orders are used.
async function setup(t,skew){
 const dir=mkdtempSync(join(tmpdir(),'occ-limit-clock-'));
 const clock={now:1900000000123},requests=[];
 let order=null;
 t.mock.method(Date,'now',()=>clock.now);
 const fetchFn=async(url,options)=>{
  const parsed=new URL(url),path=parsed.pathname,method=options.method;
  const params=Object.fromEntries(new URLSearchParams(method==='POST'?options.body:parsed.search));
  requests.push({method,path,params});
  let body;
  if(path==='/fapi/v1/time')body={serverTime:clock.now+skew};
  else if(path==='/fapi/v2/account')body={canTrade:true,assets:[
   {asset:'USDT',availableBalance:'1000',walletBalance:'1000'}],
   positions:[{symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:'0'}]};
  else if(path==='/fapi/v1/positionSide/dual')body={dualSidePosition:false};
  else if(path==='/fapi/v1/symbolConfig')body=[{symbol:'XAUUSDT',marginType:'ISOLATED',leverage:5}];
  else if(path==='/fapi/v3/positionRisk')body=[];
  else if(path==='/fapi/v1/openAlgoOrders')body=[];
  else if(path==='/fapi/v1/openOrders')body=order?.status==='NEW'?[{...order}]:[];
  else if(path==='/fapi/v1/exchangeInfo')body={symbols:[{
   symbol:'XAUUSDT',contractType:'TRADIFI_PERPETUAL',status:'TRADING',quoteAsset:'USDT',marginAsset:'USDT',
   filters:[{filterType:'LOT_SIZE',stepSize:'.001',minQty:'.001',maxQty:'1000'},
    {filterType:'MARKET_LOT_SIZE',stepSize:'.001',minQty:'.001',maxQty:'1000'},
    {filterType:'PRICE_FILTER',tickSize:'.1'},{filterType:'MIN_NOTIONAL',notional:'5'}]
  }]};
  else if(path==='/fapi/v1/ticker/price')body={symbol:'XAUUSDT',price:'2000'};
  else if(path==='/fapi/v1/order'&&method==='POST'){
   assert.equal(params.type,'LIMIT','Clock recovery must never substitute MARKET');
   order={symbol:params.symbol,orderId:101,clientOrderId:params.newClientOrderId,
    positionSide:params.positionSide,side:params.side,type:params.type,timeInForce:params.timeInForce,
    status:'NEW',price:params.price,origQty:params.quantity,executedQty:'0',avgPrice:'0'};
   body={orderId:101,clientOrderId:order.clientOrderId};
  }else if(path==='/fapi/v1/order'&&method==='DELETE'){
   assert.equal(params.origClientOrderId,order.clientOrderId);
   order.status='CANCELED';body={...order};
  }else if(path==='/fapi/v1/order'&&method==='GET')body={...order};
  else throw Error('Unexpected mocked exchange call '+method+' '+path);
  return {ok:true,status:200,json:async()=>body};
 };
 const api=new FuturesTransport({apiKey:'mock-clock-key',apiSecret:'mock-clock-secret',
  clock:()=>clock.now,fetchFn,environment:'production',productionConsent:'I_ACCEPT_LIVE_BTCUSDT',
  allowedSymbols:['XAUUSDT'],unifiedConsent:'OCC_UNIFIED_SYMBOL_EXECUTOR'});
 const s=new BrowserFutures({dataDir:dir,symbol:'XAUUSDT',transportFactory:()=>api,
  credentialVault:{exists:()=>false,load:()=>null,save:()=>{},delete:()=>{}}});
 t.after(()=>{api.close();rmSync(dir,{recursive:true,force:true});});
 await s.connect({apiKey:'mock-clock-key',apiSecret:'mock-clock-secret',environment:'production'});
 s.saveConfig({marginUSDT:200,leverage:5,entryMode:'LIMIT_PULLBACK',limitBasis:'M15_CLOSE',limitWaitSeconds:90});
 await s.arm('CHAP NHAN BTC FUTURES',2000);
 return {s,api,clock,requests};
}
const signal=side=>({id:'clock-limit-'+side,symbol:'XAUUSDT',side,barTime:900000,
 candleClose:2000,crossPrice:2000,triggerPrice:2000});
for(const skew of [120000,-1200000,7*3600000,-7*3600000])test(
 'LIMIT uses Binance GTD and signs one real pending LIMIT with clock offset '+skew,async t=>{
 const {s,api,clock,requests}=await setup(t,skew);
 const side=skew>0?'SHORT':'LONG',hostStarted=clock.now,exchangeStarted=hostStarted+skew;
 await s.signal(signal(side),true);
 const posts=requests.filter(r=>r.method==='POST');
 assert.equal(posts.length,1,s.error||'Expected exactly one LIMIT POST');
 const params=posts[0].params;
 assert.equal(posts[0].path,'/fapi/v1/order');
 assert.equal(params.symbol,'XAUUSDT');
 assert.equal(params.type,'LIMIT');
 assert.equal(params.timeInForce,'GTD');
 assert.equal(params.side,side==='LONG'?'BUY':'SELL');
 assert.equal(Number(params.timestamp),exchangeStarted);
 assert.match(params.signature,/^[0-9a-f]{64}$/);
 assert.equal(Number(params.goodTillDate),Math.floor((exchangeStarted+660000)/1000)*1000);
 assert.ok(Number(params.goodTillDate)>exchangeStarted+600000);
 assert.equal(api.offset,skew);
 assert.equal(s.halted,false,s.error);
 assert.equal(s.pendingLimit.startedAt,hostStarted);
 assert.equal(s.pendingLimit.expiresAt-hostStarted,90000);
 assert.equal(s.activeProtection,null,'NEW is pending at Binance, not an assumed fill');
 assert.ok(s.events.some(e=>e.type==='LIMIT_PENDING'&&e.message.includes('XAUUSDT')));
 clock.now+=89999;
 await s.pollLimit();
 assert.ok(s.pendingLimit,'Static exchange clock skew must not expire the local 90-second wait');
 assert.equal(requests.filter(r=>r.method==='DELETE').length,0);
 clock.now+=2;
 await s.pollLimit();
 assert.equal(requests.filter(r=>r.method==='DELETE').length,1);
 assert.equal(s.pendingLimit,null);
 assert.equal(requests.filter(r=>r.method==='POST').length,1,'Expired LIMIT must not fall back to MARKET');
});
for(const invalid of [NaN,Infinity,0,-1,Number.MAX_SAFE_INTEGER+1])test(
 'Invalid exchange clock '+String(invalid)+' fails LIMIT before sending intent or POST',async t=>{
 const {s,api,requests}=await setup(t,120000);
 api.exchangeNow=()=>invalid;
 await assert.rejects(s.submitLimit(signal('LONG'),s.account,2000),/giờ Binance|clock/i);
 assert.equal(requests.filter(r=>r.method==='POST').length,0);
 assert.equal(existsSync(s.intentPath),false);
 assert.equal(s.limitSubmissionStarted,false);
 assert.equal(s.pendingLimit,null);
 assert.equal(s.halted,false);
});
