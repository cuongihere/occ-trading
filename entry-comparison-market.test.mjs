import test from 'node:test';
import assert from 'node:assert/strict';
import {EntryComparisonMarket} from './entry-comparison-market.mjs';
import {EntryComparison} from './entry-comparison.mjs';
import {OCCSignalEngine,H4,M15} from './occ-signal-engine.mjs';
import {BinanceFeed} from './server-feed.mjs';

const symbol='BTCUSDT',start=10*H4;
const bar=(time,period,open=100,close=100)=>({symbol,time,open,close,closeTime:time+period-1});
function fixture(){
 const engine=new OCCSignalEngine({symbol}),rows=[];
 const before=Array.from({length:10},(_,i)=>bar(i*H4,H4));
 const initial=Array.from({length:16},(_,i)=>bar(start-M15*(16-i),M15));
 engine.warmup(before,initial,start);
 engine.setHealthy(true);engine.setRunning(true);
 const market=new EntryComparisonMarket(symbol,{
  forSymbol:()=>new EntryComparison({symbol,onRow:row=>rows.push(row)})
 },()=>engine);
 market.notify('status',true,start);
 const close=(time,open,price)=>{
  const candle=bar(time,M15,open,price),now=candle.closeTime+1;
  const signal=engine.onCandle(candle,{live:true,observedAt:now});
  market.notify('close',candle,signal,true,now);return signal;
 };
 const trade=(time,price,id)=>market.notify('trade',{time,price,symbol,id});
 return {market,rows,trade,close,engine};
}

test('First H4 M15 gets its actual open from the public kline and canonical OCC resolves the comparison',()=>{
 const {market,rows,trade,close,engine}=fixture();
 const feed=new BinanceFeed({symbol,clock:()=>start+100,onH4Open:(bar,now)=>market.notify('open',bar,now)});
 trade(start+10,105,1); // open is not known; this price never crossed it
 feed.consume({s:symbol,e:'kline',E:start+100,k:{s:symbol,i:'15m',x:false,t:start,T:start+M15-1,o:'105',c:'109'}});
 assert.equal(engine.currentH4,null,'The observation must not mutate the production H4 state');
 trade(start+110,106,2);
 assert.equal(rows[0].earlyPrice,106);assert.equal(rows[0].triggerPrice,105);
 const result=close(start,105,107);
 assert.equal(result.triggerPrice,rows[0].triggerPrice);
 assert.equal(rows.at(-1).status,'CONFIRMED');
});

test('A cross before the H4 basis was available cannot be backdated, while its live close is preserved',()=>{
 for(const openArrives of [true,false]){
  const {market,rows,trade,close}=fixture();
  trade(start+10,106,1);
  if(openArrives)market.notify('open',{time:start,open:105},start+100);
  trade(start+110,107,2);
  close(start,105,107);
  assert.deepEqual(rows.map(r=>r.status),['CONFIRMED_ONLY']);
  assert.equal(rows[0].earlyTime,null);assert.equal(rows[0].confirmedPrice,107);
 }
});

test('Aggregate trade ID loss makes a pending sample incomplete, preserving live close and next full candle',()=>{
 const {market,rows,trade,close}=fixture();
 market.notify('open',{time:start,open:100},start);
 trade(start+1000,101,20);trade(start+2000,102,22);
 close(start,100,102);
 assert.deepEqual(rows.map(r=>r.status),['PENDING','INCOMPLETE','INCOMPLETE']);
 assert.equal(rows.at(-1).confirmedPrice,102);
 trade(start+M15+300,99,23);close(start+M15,102,97);
 assert.equal(rows.at(-1).status,'CONFIRMED');assert.equal(rows.at(-1).side,'SHORT');
});

test('A new-bar trade ahead of the previous M15 close cannot use a stale reference',()=>{
 const {market,rows,trade,close}=fixture();
 market.notify('open',{time:start,open:100},start);
 trade(start+400,101,1);
 trade(start+M15+5,98,2); // prior M15 close has not arrived on the kline stream
 close(start,100,102);
 assert.deepEqual(rows.map(r=>r.status),['PENDING','CONFIRMED']);
 trade(start+M15+300,96,3);
 close(start+M15,102,97);
 assert.equal(rows.at(-1).status,'CONFIRMED_ONLY');
 assert.equal(rows.at(-1).confirmedPrice,97);
});
