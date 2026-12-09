import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,readFileSync,writeFileSync} from 'node:fs';
import {basename,join} from 'node:path';
import {BrowserFutures} from './futures-browser-service.mjs';
import {FuturesTransport} from './futures-transport.mjs';
import {UnifiedPortfolio} from './unified-portfolio.mjs';
import {setup} from './test-support/xau-exchange.mjs';
import {steppedTrade} from './test-support/step-stop-exchange.mjs';

const near='NEARUSDT',gold='XAUUSDT';
const readJson=path=>JSON.parse(readFileSync(path,'utf8'));
const mutations=calls=>calls.filter(({method})=>method==='POST'||method==='DELETE');

for(const offlinePeer of [false,true])test('Restart manages two protected OCC symbols with AUTO off and a separate manual position'+
 (offlinePeer?', even if the first peer cannot reconnect':''),async t=>{
 const xau=await steppedTrade(t,{symbol:gold}),other=await steppedTrade(t,{symbol:near,side:'SHORT'});
 const fixtures=[xau,other],dataDir=xau.s.dir;
 for(const path of [other.s.path,other.s.protectionPath,other.s.intentPath])
  copyFileSync(path,join(dataDir,basename(path)));
 const symbols=offlinePeer?['ETHUSDT',gold,near]:[gold,near];
 writeFileSync(join(dataDir,'unified-symbols.json'),JSON.stringify({symbols:symbols.map(symbol=>({symbol}))}));
 const btc=new BrowserFutures({dataDir,credentialVault:xau.s.vault});
 btc.api={key:xau.api.key,secret:xau.api.secret};
 const portfolio=new UnifiedPortfolio({dataDir,btc});
 const callsFrom=new Map();
 for(const fx of fixtures){
  const get=fx.api.get.bind(fx.api);
  fx.api.get=async(path,params)=>{
   const value=await get(path,params);
   if(path!=='/fapi/v2/account')return value;
   const positions=fixtures.map(({s,state})=>({symbol:s.symbol,positionSide:'BOTH',positionAmt:String(state.qty)}));
   positions.push({symbol:'SOLUSDT',positionSide:'BOTH',positionAmt:'12'});
   return {...value,positions};
  };
  portfolio.get(fx.s.symbol).transportFactory=()=>fx.api;
  callsFrom.set(fx,fx.state.calls.length);
 }
 if(offlinePeer){
  portfolio.get('ETHUSDT').transportFactory=()=>({async syncClock(){throw Error('ETH connection interrupted');},close(){}});
  await assert.rejects(portfolio.connectPeers(),/ETH connection interrupted/);
  assert.equal(portfolio.get('ETHUSDT').api,null);
 }else await portfolio.connectPeers();
 for(const fx of fixtures){
  const restored=portfolio.get(fx.s.symbol);
  assert.equal(restored.activeProtection?.entry.orderId,fx.s.activeProtection.entry.orderId,restored.error);
  assert.equal(restored.halted,false);assert.equal(restored.armed,false);
  assert.deepEqual(mutations(fx.state.calls.slice(callsFrom.get(fx))),[]);
 }
 xau.fillLeg('TP1');
 await portfolio.monitor();
 assert.equal(portfolio.get(gold).activeProtection.stop.step,1);
 assert.deepEqual(mutations(xau.state.calls.slice(callsFrom.get(xau))).map(c=>[c.method,c.p.symbol]),
  [['POST',gold],['DELETE',gold]]);
 assert.deepEqual(mutations(other.state.calls.slice(callsFrom.get(other))),[]);
 assert.ok(fixtures.every(fx=>!portfolio.get(fx.s.symbol).armed));
});

// Simulate a restart between writing the PROTECTED checkpoint and its separate
// PROTECTED intent. Both records and the original signed LIMIT come from the
// normal entry flow. External Binance actions then close XAU and cancel its exits.
async function restoredPortfolio(t){
 const fx=await setup(t,{fillImmediately:true});
 const save=fx.s.saveIntent.bind(fx.s);
 fx.s.saveIntent=record=>{if(record.phase!=='PROTECTED')save(record);};
 await fx.s.signal({id:'xau-before-external-close',symbol:gold,side:'LONG',barTime:900000,
  candleClose:3656.55,crossPrice:3654.72,triggerPrice:3654.72},true);
 assert.equal(fx.state.entry.status,'FILLED');assert.ok(fx.state.qty>0);
 assert.equal(readJson(fx.s.protectionPath).phase,'PROTECTED');
 assert.equal(readJson(fx.s.intentPath).phase,'LIMIT_FILLED');
 assert.equal(fx.state.algos.length,4);
 fx.s.disarm();fx.state.qty=0;fx.state.algos.length=0;

 const dataDir=fx.s.dir;
 writeFileSync(join(dataDir,'unified-symbols.json'),JSON.stringify({symbols:[{symbol:gold},{symbol:near}]}));
 const btc=new BrowserFutures({dataDir});
 btc.api={key:fx.api.key,secret:fx.api.secret}; // Canonical, already-attached account.
 const portfolio=new UnifiedPortfolio({dataDir,btc,publicGet:async(path,{symbol})=>{
  assert.equal(path,'/fapi/v1/ticker/price');assert.equal(symbol,near);
  return {symbol,price:'2.000'};
 }});
 const xau=portfolio.get(gold),target=portfolio.get(near),nearReads=[];
 xau.transportFactory=options=>new FuturesTransport({...options,fetchFn:fx.api.fetchFn});
 target.transportFactory=options=>new FuturesTransport({...options,fetchFn:async(url,opts)=>{
  const {pathname,searchParams}=new URL(url);assert.equal(opts.method,'GET');
  nearReads.push(pathname);
  if(searchParams.has('symbol'))assert.equal(searchParams.get('symbol'),near);
  let body;
  if(pathname==='/fapi/v2/account'){
   const response=await fx.api.fetchFn(url,opts);body=await response.json();
   body.positions.push({symbol:near,positionSide:'BOTH',positionAmt:'0'});
  }else if(pathname==='/fapi/v1/symbolConfig')body=[{symbol:near,marginType:'ISOLATED',leverage:5}];
  else if(pathname==='/fapi/v1/exchangeInfo')body={symbols:[{symbol:near,contractType:'PERPETUAL',
   quoteAsset:'USDT',marginAsset:'USDT',status:'TRADING',filters:[
    {filterType:'LOT_SIZE',minQty:'0.1',maxQty:'100000',stepSize:'0.1'},
    {filterType:'MARKET_LOT_SIZE',minQty:'0.1',maxQty:'100000',stepSize:'0.1'},
    {filterType:'PRICE_FILTER',tickSize:'0.001'},{filterType:'MIN_NOTIONAL',notional:'5'}]}]};
  else if(['/fapi/v3/positionRisk','/fapi/v1/openOrders','/fapi/v1/openAlgoOrders'].includes(pathname))body=[];
  else return fx.api.fetchFn(url,opts);
  return {ok:true,status:200,json:async()=>body};
 }});
 t.after(()=>{xau.api?.close();target.api?.close();});
 portfolio.attachMarket(near,{feed:{state:'live',healthy:()=>true},engine:{ready:true}});
 const writeCount=mutations(fx.state.calls).length;
 await portfolio.connectPeers();
 const row=portfolio.status().rows.find(row=>row.symbol===near);
 assert.ok(row.connected&&row.market.ready);assert.equal(row.armed,false);assert.equal(row.halted,false);
 assert.equal(xau.previousProtection?.phase,'PROTECTED');assert.equal(xau.halted,true);
 const enable=()=>portfolio.enable(near,'CHAP NHAN NEARUSDT FUTURES');
 const enableIndependently=async()=>{
  const before=nearReads.length;
  await enable();
  assert.ok(nearReads.slice(before).includes('/fapi/v2/account'));
  assert.equal(target.armed,true,target.autoEnableRequest?.reason);assert.equal(xau.halted,true);
  // Entry preflight still respects unrelated unresolved OCC evidence.
  await assert.rejects(portfolio.inspectPeers(near),/XAUUSDT.*checkpoint/);
 };
 const noWrites=()=>assert.equal(mutations(fx.state.calls).length,writeCount);
 return {portfolio,fx,xau,target,enableIndependently,noWrites};
}

test('An externally closed XAU does not prevent selecting AUTO for NEAR, and XAU can be reconciled independently',async t=>{
 const {fx,xau,target,enableIndependently,noWrites}=await restoredPortfolio(t);
 await enableIndependently();noWrites();
 const start=fx.state.calls.length;
 await xau.checkBinanceAndReconcile();
 assert.equal(readJson(xau.protectionPath).phase,'IDLE');assert.equal(readJson(xau.intentPath).phase,'CLEARED');
 assert.equal(xau.previousProtection,null);assert.equal(xau.halted,false);
 assert.equal(xau.armed,false);assert.equal(target.armed,true);
 const reads=fx.state.calls.slice(start);
 for(const path of ['/fapi/v2/account','/fapi/v3/positionRisk','/fapi/v1/openOrders','/fapi/v1/openAlgoOrders'])
  assert.ok(reads.filter(c=>c.path===path&&c.method==='GET'&&c.p.signature).length>=2,'Expected two signed reads of '+path);
 assert.ok(reads.some(c=>c.path==='/fapi/v1/order'&&c.p.signature&&c.response.clientOrderId===fx.state.entry.clientOrderId));
 assert.equal(target.armed,true);assert.equal(xau.armed,false);noWrites();
});

test('NEAR can arm while an unrelated foreign XAU checkpoint remains locked for verification',async t=>{
 const {fx,xau,target,enableIndependently,noWrites}=await restoredPortfolio(t);
 fx.state.entry.clientOrderId='MANUAL-FOREIGN-ENTRY';
 await enableIndependently();await assert.rejects(xau.checkBinanceAndReconcile());
 assert.equal(readJson(xau.protectionPath).phase,'PROTECTED');assert.equal(readJson(xau.intentPath).phase,'LIMIT_FILLED');
 assert.equal(target.armed,true);noWrites();
});
