import test from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './test-support/xau-exchange.mjs';

const signal=(side,barTime)=>({id:'margin-consistency-'+barTime,symbol:'XAUUSDT',side,
 barTime,candleClose:3656.55,crossPrice:3654.72,triggerPrice:3654.72});
const quote=()=>({symbol:'XAUUSDT',live:true,lastPrice:3656.55,lastReceivedAt:Date.now()});

test('XAU reverse margin settlement cannot open SHORT when account exposure disagrees with empty V3',async t=>{
 const fx=await setup(t,{fillImmediately:true,allowMarketEntry:true});
 await fx.s.signal(signal('LONG',900000),true,quote);
 assert.equal(fx.s.activeProtection?.entry.side,'LONG',fx.s.error);
 const oldAlgoIds=new Set(fx.state.algos.map(row=>String(row.algoId)));
 fx.s.setReverseOnSignal(true);
 const waits=[];fx.s.reverseSettleWait=async ms=>{waits.push(ms);};

 const start=fx.state.calls.length,fetchFn=fx.api.fetchFn;
 let closed=false,inspectsAfterClose=0,mismatchReturned=false;
 // Mock only the HTTP boundary. First the close and both sources agree FLAT,
 // but availableBalance has not settled. The later balance refresh contradicts
 // empty V3 with an explicit own-symbol nonzero account position.
 fx.api.fetchFn=async(url,options)=>{
  const path=new URL(url).pathname,params=new URLSearchParams(options.body||'');
  if(options.method==='POST'&&path==='/fapi/v1/order'&&params.get('reduceOnly')==='true')closed=true;
  if(closed&&options.method==='GET'&&path==='/fapi/v1/time')inspectsAfterClose++;
  const response=await fetchFn(url,options);
  if(closed&&options.method==='GET'&&path==='/fapi/v2/account'&&inspectsAfterClose){
   const body=await response.json();
   if(inspectsAfterClose===1)body.assets.find(row=>row.asset==='USDT').availableBalance='0';
   else{
    body.positions.find(row=>row.symbol==='XAUUSDT').positionAmt='0.100';
    mismatchReturned=true;
   }
   return {...response,json:async()=>body};
  }
  return response;
 };

 await fx.s.signal(signal('SHORT',1800000),true,quote);
 assert.equal(mismatchReturned,true,'The later signed balance refresh must expose the disagreement');
 assert.ok(waits.includes(200),'The reversal must actually reach balance settlement');
 assert.equal(fx.s.account.positionBTC,0);
 assert.equal(fx.s.account.accountPositionBTC,.1);
 assert.equal(fx.s.account.positionSourcesAgree,false);
 const calls=fx.state.calls.slice(start),posts=calls.filter(call=>call.method==='POST');
 assert.equal(posts.length,1,'Only the original reduceOnly close may be posted; no opposite entry or new protection');
 assert.equal(posts[0].path,'/fapi/v1/order');
 assert.equal(posts[0].p.symbol,'XAUUSDT');assert.equal(posts[0].p.type,'MARKET');
 assert.equal(posts[0].p.side,'SELL');assert.equal(posts[0].p.reduceOnly,'true');
 assert.equal(posts[0].p.quantity,'0.273');
 const cancellations=calls.filter(call=>call.method==='DELETE');
 assert.equal(cancellations.length,oldAlgoIds.size);
 assert.deepEqual(new Set(cancellations.map(call=>call.p.algoId)),oldAlgoIds);
 assert.ok(cancellations.every(call=>call.path==='/fapi/v1/algoOrder'&&call.p.symbol==='XAUUSDT'));
 assert.equal(fx.state.qty,0);assert.equal(fx.state.algos.length,0);
 assert.equal(fx.s.activeProtection,null);assert.equal(fx.s.previousProtection,null);
 assert.equal(fx.s.halted,true,'Contradictory settlement must retain the trading safety lock');
 assert.equal(fx.s.armed,true,'The safety lock must not silently change the AUTO switch');
 assert.equal(fx.s.busy,false);

 const writeCount=fx.state.calls.filter(call=>call.method!=='GET').length;
 await fx.s.signal(signal('SHORT',2700000),true,quote);
 assert.equal(fx.state.calls.filter(call=>call.method!=='GET').length,writeCount,
  'A later signal cannot repeat the close, cancellations, or opposite entry while halted');
});
