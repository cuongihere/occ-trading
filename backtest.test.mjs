import test from 'node:test';
import assert from 'node:assert/strict';
import {simulate} from './backtest.mjs';
import {M15,H4} from './occ-signal-engine.mjs';
function sample(){
 const start=10*H4;
 const rows=(n,dt,from)=>Array.from({length:n},(_,i)=>[from+i*dt,100,100,100,100,1,from+(i+1)*dt-1]);
 return {symbol:'NEARUSDT',capital:1000,config:{marginUSDT:100,leverage:1},fee:0,slip:0,maintenance:.5,
 filters:{tick:.01,step:.01,minQty:.01,maxQty:100,minNotional:5},h4:rows(9,H4,0),warm:rows(16,M15,start-H4),minutes:rows(45,60000,start)};
}
function signals(...seq){return {warmup(){},setHealthy(){},setRunning(){},onCandle(){return seq.shift();}};}
const long={side:'LONG'};
test('Real engine uses next open, never M15 high before signal',()=>{
 const x=sample();x.minutes[14][2]=120;x.minutes[14][4]=101;
 const r=simulate(x);assert.equal(r.events[0].t,x.minutes[15][0]);assert.equal(r.net,0);
});
test('Both extremes in a minute prioritize stop for long and short',()=>{
 for(const side of ['LONG','SHORT']){
  const x=sample();x.minutes[15][2]=105;x.minutes[15][3]=95;
  assert.equal(simulate(x,signals({side})).net,-1);
 }
});
test('Each step uses buffer and remaining position',()=>{
 const x=sample();Object.assign(x.config,{stepStopEnabled:true,stepStopBufferPct:.2});
 x.minutes[15][2]=101;x.minutes[16].splice(1,4,101,102,101,101);
 const r=simulate(x,signals(long));
 assert.deepEqual(r.events.filter(e=>e.type==='Dời SL').map(e=>e.price),[99.8,100.79]);
 assert.equal(r.events.at(-1).qty,.34);
});
test('Continuation rebuilds exits on net size, fees and funding reconcile',()=>{
 const x=sample();Object.assign(x.config,{continuationEnabled:true,continuationMarginUSDT:101});
 x.fee=.05;x.funding=[{fundingTime:x.minutes[25][0],fundingRate:.001,markPrice:100}];
 for(const row of x.minutes.slice(30))row.splice(1,4,101,101,101,101);
 const r=simulate(x,signals(long,{...long,kind:'CONTINUATION'}));
 assert.equal(r.adds,1);assert.equal(r.trades[0].entry,100.5);assert.equal(r.events.at(-1).qty,2);
 assert.ok(Math.abs(r.net-(1-.1-.2015))<1e-9);
});
test('Missing minutes abort and unavailable margin never borrows capital',()=>{
 const x=sample();x.capital=50;assert.equal(simulate(x,signals(long)).skipped,1);
 x.minutes[8][0]++;assert.throws(()=>simulate(x),/thiếu/);
});
test('Partial LIMIT minute cannot use later low',()=>{
 const x=sample();x.config.entryMode='LIMIT_PULLBACK';x.minutes[16][3]=99;x.minutes[17][3]=99;
 const r=simulate(x,signals({...long,crossPrice:100}));
 assert.equal(r.expired,1);assert.equal(r.trades.length,0);
});
test('Worker loads public data only and returns a complete period',async t=>{
 const x=sample();const prev=globalThis.fetch;
 const messages=[];
 globalThis.self=globalThis;globalThis.postMessage=m=>messages.push(m);
 t.after(()=>{globalThis.fetch=prev;delete globalThis.self;delete globalThis.postMessage;delete globalThis.onmessage;});
 globalThis.fetch=async url=>{
  const u=new URL(url);assert.equal(u.origin,'https://fapi.binance.com');
  if(u.pathname.endsWith('exchangeInfo'))return Response.json({symbols:[{symbol:x.symbol,contractType:'PERPETUAL',filters:[
   {filterType:'LOT_SIZE',stepSize:.01,minQty:.01,maxQty:100},{filterType:'PRICE_FILTER',tickSize:.01},{filterType:'MIN_NOTIONAL',notional:5}]}]});
  assert.equal(u.pathname,'/fapi/v1/klines');
  const q=u.searchParams,dt={'1m':60000,'15m':M15,'4h':H4}[q.get('interval')],end=+q.get('endTime')+1;
  const from=q.has('startTime')?+q.get('startTime'):end-dt*200;
  return Response.json(Array.from({length:(end-from)/dt},(_,i)=>[from+i*dt,100,100,100,100,0,from+(i+1)*dt-1]));
 };
 await import('./backtest-worker.mjs');
 await self.onmessage({data:{...x,start:300*H4,end:301*H4}});
 assert.equal(messages.at(-1).result?.bars.length,16,messages.at(-1).error);
});
