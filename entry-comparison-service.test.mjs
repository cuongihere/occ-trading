import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {EntryComparisons} from './entry-comparison-service.mjs';
import {M15} from './occ-signal-engine.mjs';

function temp(t) {
 const dir = mkdtempSync(join(tmpdir(),'occ-entry-'));
 t.after(()=>rmSync(dir,{force:true,recursive:true,maxRetries:10,retryDelay:50}));
 return dir;
}
const query = (symbol='ALL',page=1,days=1)=>({symbol,days,page});
const bar = (symbol,time,close)=>({symbol,time,close,closeTime:time+M15-1});
const sig = (symbol,barTime,side)=>({symbol,barTime,side,triggerPrice:100});
function early(observer,symbol,time,previous,price) {
 observer.trade({symbol,time:time+1000,price},{barTime:time,previous,triggerPrice:100});
}

test('entry comparison filters the persisted sample and computes statistics before pagination',async t=>{
 const service = new EntryComparisons(temp(t));
 try {
  const btc = 'BTCUSDT', near = 'NEARUSDT';
  const start = Math.floor(Date.now()/M15)*M15-60*M15;
  const observer = service.forSymbol(btc);
  observer.resume(start);
  for (let i=0;i<56;i++) {
   const time = start+i*M15;
   early(observer,btc,time,-1,101);
   const matched = i%2===0;
   observer.close(bar(btc,time,matched?102:99),matched?sig(btc,time,'LONG'):null);
  }
  const peer = service.forSymbol(near);
  peer.resume(start);
  peer.close(bar(near,start,98),sig(near,start,'SHORT'));
  const result = await service.read(query());
  assert.deepEqual(result.symbols,[btc,near]);
  assert.equal(result.total,57);
  assert.equal(result.rows.length,50);
  assert.equal(result.summary.confirmationRate,50);
  assert.equal(result.summary.matched,28);
  assert.equal(result.summary.withdrawn,28);
  assert.equal(result.summary.confirmedOnly,1);
  assert.ok(Math.abs(result.summary.averageImprovementBps-10000/102)<1e-10);
  assert.equal(result.summary.averageLeadMs,M15-1000);
  const second = await service.read(query(btc,8));
  assert.equal(second.page,2);
  assert.equal(second.rows.length,6);
  assert.equal(second.total,56);
  const peerOnly = await service.read(query(near));
  assert.equal(peerOnly.summary.averageImprovementBps,null);
  assert.equal(peerOnly.summary.confirmationRate,null);
 } finally { await service.close(); }
});

test('mixed observed states keep the 7 / 16 confirmation denominator and matched-only price and time averages',async t=>{
 const service=new EntryComparisons(temp(t)),symbol='BTCUSDT';
 const start=Math.floor(Date.now()/M15)*M15-20*M15;
 try {
  const observer=service.forSymbol(symbol);
  observer.resume(start);
  function crossing(time,side='LONG') {
   const triggerPrice=side==='LONG'?90:110;
   observer.trade({symbol,time:time+334000,price:side==='LONG'?99.7838:100.2162},
    {barTime:time,previous:side==='LONG'?-1:1,triggerPrice});
   return {symbol,barTime:time,side,triggerPrice};
  }
  for(let i=0;i<16;i++) {
   const time=start+i*M15,side=i%2?'SHORT':'LONG';
   const signal=crossing(time,side),matched=i<7;
   observer.close(bar(symbol,time,matched?100:side==='LONG'?89:111),matched?signal:null);
  }
  const interrupted=start+16*M15,signal=crossing(interrupted);
  observer.interrupt();observer.resume(interrupted+335000);
  observer.close(bar(symbol,interrupted,200),signal);
  const confirmedOnly=start+17*M15;
  observer.close(bar(symbol,confirmedOnly,100),{symbol,barTime:confirmedOnly,side:'LONG',triggerPrice:90});
  crossing(start+18*M15);
  const result=await service.read(query());
  assert.equal(result.total,19);
  assert.equal(result.summary.matched,7);
  assert.equal(result.summary.withdrawn,9);
  assert.equal(result.summary.pending,1);
  assert.equal(result.summary.confirmedOnly,1);
  assert.equal(result.summary.incomplete,1);
  assert.equal(result.summary.confirmationRate,43.75);
  assert.ok(Math.abs(result.summary.averageImprovementBps-21.62)<1e-10);
  assert.equal(result.summary.averageLeadMs,566000);
  const incomplete=result.rows.find(row=>row.status==='INCOMPLETE');
  assert.equal(incomplete.earlyPrice,99.7838);
  assert.equal(incomplete.confirmedPrice,200);
  assert.equal(incomplete.improvementBps,null);
  assert.equal(incomplete.leadMs,null);
  for(const row of result.rows.filter(row=>row.status!=='CONFIRMED')) {
   assert.equal(row.improvementBps,null);
   assert.equal(row.leadMs,null);
  }
 } finally { await service.close(); }
});

test('unclean restart preserves early evidence and excludes incomplete pairs from aggregates',async t=>{
 const dir = temp(t), symbol = 'ETHUSDT';
 const time = Math.floor(Date.now()/M15)*M15-M15;
 const first = new EntryComparisons(dir);
 try {
  const obs=first.forSymbol(symbol);
  obs.resume(time);
  early(obs,symbol,time,1,99);
  assert.equal((await first.read(query())).summary.pending,1);
 } finally { await first.close(); }
 // Simulate the last durable row from a process that lost power before graceful shutdown.
 const db = new DatabaseSync(join(dir,'entry-comparison.sqlite'));
 db.exec("UPDATE entries SET status='PENDING'"); db.close();
 const after = new EntryComparisons(dir);
 try {
  const obs=after.forSymbol(symbol);
  obs.resume(time+4000);
  obs.close(bar(symbol,time,96),sig(symbol,time,'SHORT'));
  const result = await after.read(query());
  assert.equal(result.total,1);
  assert.equal(result.summary.incomplete,1);
  assert.equal(result.summary.confirmedOnly,0);
  assert.equal(result.summary.confirmationRate,null);
  assert.equal(result.rows[0].earlyPrice,99);
  assert.equal(result.rows[0].confirmedPrice,96);
  assert.equal(result.rows[0].improvementBps,null);
 } finally { await after.close(); }
});

test('unavailable comparison storage reports the problem only to its reader',async t=>{
 const dir=temp(t);
 writeFileSync(join(dir,'entry-comparison.sqlite'),'invalid sqlite contents');
 const service=new EntryComparisons(dir);
 try {
  await assert.rejects(service.read(query()),/not a database|malformed/);
 } finally { await service.close(); }
});
