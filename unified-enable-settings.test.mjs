import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrowserFutures} from './futures-browser-service.mjs';
import {UnifiedPortfolio} from './unified-portfolio.mjs';
import {FuturesTransport} from './futures-transport.mjs';

const marginPath='/fapi/v1/marginType',leveragePath='/fapi/v1/leverage';
const response=(body,status=200)=>({ok:status===200,status,json:async()=>body});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

async function fixture(t,{symbol='1000PEPEUSDT',marginType='CROSSED',leverage=20}={}){
 const dataDir=mkdtempSync(join(tmpdir(),'occ-enable-settings-'));
 const source={key:'fixture-key',secret:'fixture-secret'};
 const state={marginType,leverage,qty:0,accountQty:null,hedge:false};
 const hooks={},calls=[];
 const price=symbol==='1000PEPEUSDT'?0.01:5;
 const market={symbol,contractType:'PERPETUAL',status:'TRADING',quoteAsset:'USDT',marginAsset:'USDT',filters:[
  {filterType:'LOT_SIZE',minQty:'0.1',stepSize:'0.1',maxQty:'1000000'},
  {filterType:'MARKET_LOT_SIZE',minQty:'0.1',stepSize:'0.1',maxQty:'1000000'},
  {filterType:'MIN_NOTIONAL',notional:'5'},{filterType:'PRICE_FILTER',tickSize:'0.000001'}
 ]};
 const info={symbols:[market]};
 const fetchFn=async(url,options)=>{
  const address=new URL(url),params=new URLSearchParams(options.method==='POST'?options.body:address.search);
  const path=address.pathname,call={method:options.method,path,params:Object.fromEntries(params)};
  calls.push(call);
  if(params.has('symbol'))assert.equal(params.get('symbol'),symbol);
  const publicRequest=['/fapi/v1/time','/fapi/v1/exchangeInfo','/fapi/v1/ticker/price'].includes(path);
  if(!publicRequest){
   const signature=params.get('signature');params.delete('signature');
   assert.equal(signature,createHmac('sha256',source.secret).update(params.toString()).digest('hex'));
   assert.equal(options.headers['X-MBX-APIKEY'],source.key);
  }
  if(options.method==='POST'){
   assert.ok([marginPath,leveragePath].includes(path),'Enabling AUTO must not place an order');
   const apply=()=>{
    if(path===marginPath)state.marginType=params.get('marginType');
    else state.leverage=Number(params.get('leverage'));
    return response(path===marginPath?{code:200,msg:'success'}:{symbol,leverage:state.leverage});
   };
   return hooks.post?hooks.post(call,apply):apply();
  }
  assert.equal(options.method,'GET');
  await hooks.get?.(call);
  let body;
  switch(path){
   case '/fapi/v1/time':body={serverTime:Date.now()};break;
   case '/fapi/v1/exchangeInfo':body=info;break;
   case '/fapi/v1/ticker/price':body={symbol,price:String(price)};break;
   case '/fapi/v2/account':body={canTrade:true,assets:[{asset:'USDT',walletBalance:'1000',availableBalance:'1000'}],
    positions:[{symbol,positionSide:'BOTH',positionAmt:String(state.accountQty??state.qty)}]};break;
   case '/fapi/v1/symbolConfig':body=[{symbol,marginType:state.marginType,leverage:state.leverage}];break;
   case '/fapi/v1/positionSide/dual':body={dualSidePosition:state.hedge};break;
   case '/fapi/v3/positionRisk':body=state.qty?[{symbol,positionSide:'BOTH',positionAmt:String(state.qty),
    entryPrice:String(price),markPrice:String(price),unRealizedProfit:'0'}]:[];break;
   case '/fapi/v1/openOrders':case '/fapi/v1/openAlgoOrders':case '/fapi/v1/allAlgoOrders':
   case '/fapi/v1/allOrders':case '/fapi/v1/income':case '/fapi/v1/userTrades':body=[];break;
   default:throw Error('Unexpected fixture endpoint '+path);
  }
  return response(body);
 };
 const btc=new BrowserFutures({dataDir,credentialVault:{exists:()=>false,load:()=>null}});
 const p=new UnifiedPortfolio({dataDir,btc,publicGet:async path=>{
  if(path.endsWith('exchangeInfo'))return info;
  assert.equal(path,'/fapi/v1/ticker/price');
  await hooks.quote?.();
  return {symbol,price:String(price)};
 }});
 await p.add(symbol);
 const service=p.get(symbol);
 service.transportFactory=options=>new FuturesTransport({...options,fetchFn});
 btc.api=source;
 p.attachMarket(symbol,{feed:{state:'live',healthy:()=>true},engine:{ready:true}});
 t.after(()=>{service.api?.close();rmSync(dataDir,{force:true,recursive:true});});
 await p.connectPeers();
 await service.checkBinanceAndReconcile();
 assert.equal(service.account.positionSourcesAgree,true);
 assert.equal(service.halted,false);assert.equal(service.account.positionBTC,0);
 const writes=()=>calls.filter(call=>call.method!=='GET');
 assert.deepEqual(writes(),[],'Adding, connecting and reconciling a new flat symbol only reads Binance');
 const enable=()=>p.enable(symbol,'CHAP NHAN '+symbol+' FUTURES');
 const retry=async()=>{if(service.autoEnableRequest)service.autoEnableRequest.retryAt=0;await p.pollLimits();};
 return {p,service,source,state,hooks,calls,writes,enable,retry};
}

for(const [symbol,marginType,leverage,expected] of [
 ['1000PEPEUSDT','CROSSED',20,[marginPath,leveragePath]],
 ['DOTUSDT','ISOLATED',10,[leveragePath]],
 ['DOTUSDT','ISOLATED',5,[]]
])test('Fresh '+symbol+' '+marginType+' '+leverage+'x arms through its normal AUTO entry point',async t=>{
 const fx=await fixture(t,{symbol,marginType,leverage});
 await fx.enable();
 assert.equal(fx.service.armed,true,fx.service.autoEnableRequest?.reason);
 assert.equal(fx.service.autoEnableRequest,null);
 assert.equal(fx.service.account.marginType,'ISOLATED');
 assert.equal(fx.service.account.leverage,5);
 assert.deepEqual(fx.writes().map(c=>c.path),expected);
 for(const mutation of fx.writes()){
  const after=fx.calls.slice(fx.calls.indexOf(mutation)+1);
  assert.ok(after.some(c=>c.method==='GET'&&c.path==='/fapi/v1/symbolConfig'));
 }
 await fx.enable();await fx.retry();
 assert.deepEqual(fx.writes().map(c=>c.path),expected,'Repeated enable does not repeat settings or place orders');
});

for(const path of [marginPath,leveragePath])test('Lost '+path+' acknowledgement is recovered from signed readback',async t=>{
 const fx=await fixture(t);
 fx.hooks.post=(call,apply)=>{const result=apply();if(call.path===path)throw Error('Connection reset after acceptance');return result;};
 await fx.enable();
 assert.equal(fx.service.armed,true,fx.service.autoEnableRequest?.reason);
 assert.deepEqual(fx.writes().map(c=>c.path),[marginPath,leveragePath]);
});

test('Margin -4046 is accepted only when signed inspection observes ISOLATED',async t=>{
 const fx=await fixture(t);
 fx.hooks.post=(call,apply)=>{
  if(call.path!==marginPath)return apply();
  fx.state.marginType='ISOLATED';
  return response({code:-4046,msg:'No need to change margin type.'},400);
 };
 await fx.enable();
 assert.equal(fx.service.armed,true,fx.service.autoEnableRequest?.reason);
 assert.deepEqual(fx.writes().map(c=>c.path),[marginPath,leveragePath]);
});

test('A rejected setting leaves AUTO pending; a later poll reads again and can finish',async t=>{
 const fx=await fixture(t);
 fx.hooks.post=()=>response({code:-4167,msg:'Cannot change margin type.'},400);
 await fx.enable();
 assert.equal(fx.service.armed,false);assert.ok(fx.service.autoEnableRequest?.reason);
 assert.deepEqual(fx.writes().map(c=>c.path),[marginPath]);
 assert.equal(fx.state.marginType,'CROSSED');
 delete fx.hooks.post;
 await fx.retry();
 assert.equal(fx.service.armed,true,fx.service.autoEnableRequest?.reason);
 assert.deepEqual(fx.writes().map(c=>c.path),[marginPath,marginPath,leveragePath]);
});

test('A failed signed readback defers arming and the next poll avoids resubmitting a completed change',async t=>{
 const fx=await fixture(t,{marginType:'ISOLATED'});
 let failRead=false;
 fx.hooks.post=(call,apply)=>{const result=apply();failRead=true;return result;};
 fx.hooks.get=call=>{if(failRead&&call.path==='/fapi/v1/symbolConfig'){failRead=false;throw Error('Read interrupted');}};
 await fx.enable();
 assert.equal(fx.service.armed,false);assert.ok(fx.service.autoEnableRequest);
 assert.equal(fx.state.leverage,5);
 await fx.retry();
 assert.equal(fx.service.armed,true,fx.service.autoEnableRequest?.reason);
 assert.deepEqual(fx.writes().map(c=>c.path),[leveragePath]);
});

for(const change of ['AUTO OFF','API changed'])test(change+' while preflight is pending prevents configuration mutations',async t=>{
 const fx=await fixture(t),started=deferred(),release=deferred();
 let paused=false;
 fx.hooks.get=async call=>{
  if(call.path==='/fapi/v1/symbolConfig'&&!paused){paused=true;started.resolve();await release.promise;}
 };
 const enabling=fx.enable();await started.promise;
 if(change==='AUTO OFF')await fx.p.disable(fx.service.symbol);
 else fx.p.btc.api={...fx.source};
 release.resolve();await enabling;await fx.retry();
 assert.equal(fx.service.armed,false);assert.equal(fx.service.autoEnableRequest,null);
 assert.deepEqual(fx.writes(),[]);
});

for(const change of ['AUTO OFF','API changed'])test(change+' after margin assignment prevents the next setting and arming',async t=>{
 const fx=await fixture(t);
 fx.hooks.post=async(call,apply)=>{
  const result=apply();
  if(change==='AUTO OFF')await fx.p.disable(fx.service.symbol);
  else fx.p.btc.api={...fx.source};
  return result;
 };
 await fx.enable();await fx.retry();
 assert.equal(fx.service.armed,false);assert.equal(fx.service.autoEnableRequest,null);
 assert.deepEqual(fx.writes().map(c=>c.path),[marginPath]);
 assert.equal(fx.state.leverage,20);
});

test('A position appearing after margin change prevents leverage mutation and arming',async t=>{
 const fx=await fixture(t);
 fx.hooks.post=(call,apply)=>{const result=apply();fx.state.qty=100;return result;};
 await fx.enable();
 assert.equal(fx.service.armed,false);assert.ok(fx.service.autoEnableRequest);
 assert.deepEqual(fx.writes().map(c=>c.path),[marginPath]);
 assert.equal(fx.state.leverage,20);
});

test('Replacing the saved configuration during setup invalidates the captured leverage target',async t=>{
 const fx=await fixture(t);
 fx.hooks.post=(call,apply)=>{
  const result=apply();
  fx.service.config={...fx.service.config,leverage:7};
  return result;
 };
 await fx.enable();
 assert.equal(fx.service.armed,false);assert.ok(fx.service.autoEnableRequest);
 assert.deepEqual(fx.writes().map(c=>c.path),[marginPath]);
 assert.equal(fx.state.leverage,20);
});

test('An account switch during the final arm inspection invalidates the completed setup',async t=>{
 const fx=await fixture(t,{marginType:'ISOLATED',leverage:5});
 let switched=false;
 fx.hooks.quote=()=>{
  fx.hooks.get=call=>{
   if(call.path==='/fapi/v1/symbolConfig'&&!switched){
    switched=true;fx.p.btc.api={...fx.source};
   }
  };
 };
 await fx.enable();
 assert.equal(switched,true,'Switch must happen in an inspection after price lookup');
 assert.equal(fx.service.armed,false);
 await fx.retry();
 assert.equal(fx.service.autoEnableRequest,null);
 assert.deepEqual(fx.writes(),[]);
});

test('Saving settings while the final price lookup waits invalidates setup before arming',async t=>{
 const fx=await fixture(t,{marginType:'ISOLATED',leverage:5}),started=deferred(),release=deferred();
 fx.hooks.quote=async()=>{started.resolve();await release.promise;};
 const enabling=fx.enable();await started.promise;
 fx.p.configure(fx.service.symbol,{leverage:7});
 release.resolve();await enabling;
 assert.equal(fx.service.config.leverage,7);
 assert.equal(fx.state.leverage,5);
 assert.equal(fx.service.armed,false);
 assert.match(fx.service.autoEnableRequest?.reason,/cấu hình đã đổi/);
 assert.deepEqual(fx.writes(),[]);
});

for(const mode of ['Hedge','Conflicting positions'])test(mode+' blocks AUTO before any settings are changed',async t=>{
 const fx=await fixture(t);
 if(mode==='Hedge')fx.state.hedge=true;
 else fx.state.accountQty=1;
 await fx.enable();
 assert.equal(fx.service.armed,false);assert.ok(fx.service.autoEnableRequest);
 assert.deepEqual(fx.writes(),[]);
});
