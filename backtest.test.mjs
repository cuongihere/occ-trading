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

import {portfolio} from './backtest.mjs';
import {universe,metrics,shortlist} from './backtest-scan.mjs';
import {openTests} from './backtest-store.mjs';
import {defaultLiveConfig} from './futures-sizing.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('SQLite survives reopening, idempotent imports and pinned runs survive pruning',t=>{
 const dir=mkdtempSync(join(tmpdir(),'occ-scan-')),path=join(dir,'bt.sqlite');
 let db=openTests(path);t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
 const run={x:{symbol:'NEARUSDT',start:0,end:M15,capital:1000,config:defaultLiveConfig},net:1,dd:0,total:1,wins:1};
 db.update({op:'import',runs:[run]});db.update({op:'import',runs:[run]});
 assert.equal(db.list().saved.length,1);
 db.update({op:'pin',id:1,pin:true});db.update({op:'rename',id:1,name:'Test A'});
 for(let i=0;i<102;i++)db.update({op:'add',run});
 db.update({op:'watch',symbol:'NEARUSDT'});
 db.close();db=openTests(path);
 assert.equal(db.list().saved.length,101);
 assert.equal(db.list().saved.at(-1).id,4);
 const {saved,watch}=db.update({op:'clear'});
 assert.equal(saved.length,1);assert.equal(saved[0].name,'Test A');assert.deepEqual(watch,['NEARUSDT']);
 assert.equal(db.update({op:'delete',id:1}).saved.length,0);
 assert.throws(()=>db.update({op:'add',run:{...run,x:{...run.x,config:{}}}}),/không hợp lệ/);
});
test('Universe screens listing, status, volume and keeps custom priority',()=>{
 const rows=['AAA','BBB','CCC','DDD'].map((s,i)=>({symbol:s+'USDT',onboardDate:i===3?1e12:0,status:i===2?'BREAK':'TRADING',contractType:'PERPETUAL',quoteAsset:'USDT'}));
 const v=rows.map(({symbol},i)=>({symbol,quoteVolume:(i+1)*1e6}));
 const opts={scope:'all',at:2e12,minAge:30,minVolume:1,start:1e11};
 assert.deepEqual(universe(rows,v,opts),['BBBUSDT','AAAUSDT']);
 assert.deepEqual(universe(rows,v,{...opts,scope:'custom',symbols:['AAAUSDT','BBBUSDT']}),['AAAUSDT','BBBUSDT']);
 assert.deepEqual(universe(rows,v,{...opts,minVolume:2}),['BBBUSDT']);
});
test('Coarse M15 matches minute signals on the same bars and no holdout in shortlist',()=>{
 const x=sample();x.minutes[14][2]=102;x.minutes[14][4]=101;
 const r=simulate(x);
 const c=simulate({...x,coarse:true,minutes:r.bars.map(b=>[b.time,b.open,b.high,b.low,b.close])});
 assert.deepEqual(c.trades,r.trades);
 const m=metrics(c,x);
 assert.equal(m.score,0);
 const a={...m,symbol:'A',score:55,test:{net:-100}},b={...m,symbol:'B',score:25,test:{net:500}};
 assert.deepEqual(shortlist([a,a,b],2),['A','B']);
});
test('Shared account reserves margin before simultaneous signals and reconciles totals',()=>{
 const x=sample();x.capital=150;x.minutes[14][2]=102;x.minutes[14][4]=101;
 for(const row of x.minutes.slice(16))row.splice(1,4,101,101,101,101);
 const y={...x,symbol:'BTCUSDT'};
 const r=portfolio([x,y]);assert.equal(r.maxMargin,100);
 assert.equal(r.rows[0].total,1);assert.equal(r.rows[1].total,0);
 assert.equal(r.rows[1].skipped,1);assert.equal(r.net,simulate(x).net);
 const both=portfolio([x,y].map(z=>({...z,capital:1000})));
 assert.equal(both.maxMargin,200);assert.equal(both.net,simulate(x).net*2);
});

import {sidewayFilter,settings,summary} from './backtest-sideway.mjs';
function filterFixture(options,config={}){
 const f=sidewayFilter(options,{...defaultLiveConfig,...config});
 let t=0,trend=null;
 function bar(close,side,high=close,low=close,kind='CROSS'){
  if(side&&kind==='CROSS')trend=side;
  return f.observe({close,high,low,closeTime:(++t)*M15-1},side?{side,kind}:null,trend);
 }
 return {bar,f};
}
test('Sideway: separated crosses, fixed wick range, continuation suppressed and latest direction released once',()=>{
 const {bar,f}=filterFixture({cluster:true});
 bar(100,'LONG',120,80);
 for(let i=0;i<10;i++)bar(100.1);
 bar(99.9,'SHORT',100.2,99.8);
 for(let i=0;i<7;i++)bar(99.95);
 assert.equal(bar(100,'LONG'),null);
 const z=f.stats().zones[0];assert.equal(z.high,100.2);assert.equal(z.low,99.8);
 assert.equal(bar(100,'LONG',104,99,'CONTINUATION'),null);
 assert.equal(bar(99.9,'SHORT'),null);
 assert.equal(bar(99.75),null);
 assert.equal(bar(99.6).side,'SHORT');assert.equal(bar(99.5),null);
 assert.equal(z.high,100.2);assert.equal(z.low,99.8);
 assert.equal(f.stats().blocked,3);assert.equal(f.stats().breakouts,1);
});
test('Sideway: TP1 uses only following bars, honors points and resets on a touch',()=>{
 const {bar,f}=filterFixture({missed:true,missCount:2},{tpMode:'Points',tp1Val:2});
 bar(10,'LONG',18,7);
 bar(10,'SHORT',12,10);
 assert.equal(bar(10,'LONG').side,'LONG');
 assert.equal(bar(10,'SHORT'),null);
 assert.equal(f.stats().zones.length,1);
});
test('Sideway: no memory waits for a fresh cross, large favorable movement disarms clustering',()=>{
 const {bar,f}=filterFixture({cluster:true,remember:false});
 bar(100,'LONG');bar(100,'SHORT',102,100);
 assert.equal(bar(100,'LONG').side,'LONG');
 assert.equal(f.stats().zones.length,0);
 assert.equal(bar(100,'SHORT'),null);
 assert.equal(bar(99),null);assert.equal(bar(101,'LONG').side,'LONG');
 assert.throws(()=>settings({missCount:1}));
});
test('Sideway: keep protective stop during lock then enter on confirmed breakout after SL',()=>{
 const x=sample();x.config.reverseOnSignal=true;x.config.slPercent=.5;
 x.minutes=Array.from({length:90},(_,i)=>[10*H4+i*60000,100,100,100,100]);
 x.minutes[48][2]=101;
 for(let i=60;i<90;i++)x.minutes[i].splice(1,4,101,101,101,101);
 function engine(){
  let n=0;
  return {...signals(),history:[],onCandle(){
   const side=['LONG','SHORT','LONG'][n++];
   this.history.push({openSeries:100,closeSeries:side==='SHORT'?99:101});
   return side?{side}:null;
  }};
 }
 const before=simulate(x,engine());
 assert.deepEqual(simulate({...x,sideway:{cluster:false,missed:false}},engine()),before);
 const r=simulate({...x,sideway:{cluster:true}},engine());
 assert.equal(summary(before).reversals,2);assert.equal(summary(r).reversals,1);
 assert.equal(r.trades[1].type,'SL');assert.equal(r.trades[2].start,x.minutes[75][0]);
 assert.equal(r.trades[2].side,'LONG');
});
