import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {UnifiedPortfolio} from './unified-portfolio.mjs';

function session(symbol,{armed=false,halted=false}={}){
 const events=[];
 return {symbol,api:{},armed,halted,events,log:(type,message)=>events.push({type,message}),
  autoReconcile:async()=>({status:'clean'}),refreshAccountOverview:async()=>{}};
}
function portfolio(btc,peers=[]){
 const p=new UnifiedPortfolio({dataDir:'.',btc});
 p.peers=new Map(peers.map(s=>[s.symbol,s]));
 return p;
}
function deferred(){
 let resolve;
 const promise=new Promise(done=>{resolve=done;});
 return {promise,resolve};
}

test('a 15-minute audit covers connected symbols with AUTO on or off and an error on one does not strand peers',async()=>{
 const btc=session('BTCUSDT'),near=session('NEARUSDT',{armed:true,halted:true}),xau=session('XAUUSDT');
 const offline=session('ETHUSDT');offline.api=null;
 const p=portfolio(btc,[xau,near,offline]),calls=[];
 for(const s of [btc,near,xau,offline])s.autoReconcile=async()=>{
  calls.push(s.symbol);
  if(s===near)throw Error('Binance chưa xác nhận Algo ID');
  return {status:'clean'};
 };
 await p.reconcileAll();
 assert.deepEqual(calls,['NEARUSDT','BTCUSDT','XAUUSDT']);
 assert.match(near.events.at(-1).message,/15 phút.*Algo ID/);
 assert.equal(near.armed,true);assert.equal(btc.armed,false);
 assert.equal(xau.events.at(-1).type,'AUTO_RECONCILE');
 const server=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
 assert.match(server,/periodically\('OCC auto reconciliation',15\*60\*1000,\(\)=>portfolio\.reconcileAll\(\)\)/);
});

test('concurrent startup and scheduled audits coalesce; an old session queued behind a trade is never inspected',async()=>{
 const btc=session('BTCUSDT'),pending=session('XAUUSDT');
 const p=portfolio(btc,[pending]),entered=deferred(),release=deferred();
 let checks=0;btc.autoReconcile=async()=>{checks++;return {status:'clean'};};
 pending.autoReconcile=async()=>assert.fail('disconnected session reused');
 const trade=p.serial(async()=>{entered.resolve();await release.promise;});await entered.promise;
 const first=p.reconcileAll('Kết nối Binance'),second=p.reconcileAll();
 assert.equal(first,second);assert.equal(checks,0);
 p.peers.delete(pending.symbol);release.resolve();await Promise.all([trade,first,second]);
 assert.equal(checks,1);
});

test('polling a newly halted LIMIT starts an immediate audit and unresolved reads back off without enabling AUTO',async()=>{
 const btc=session('BTCUSDT'),p=portfolio(btc);let now=0,attempts=0;
 p.monotonicClock=()=>now;
 btc.pendingLimit={orderId:'3'};
 btc.pollLimit=async()=>{btc.halted=true;};
 btc.autoReconcile=async()=>{
  attempts++;
  if(attempts===1)throw Error('Đang chờ xác nhận Binance');
  btc.halted=false;return {status:'clean'};
 };
 await p.pollLimits();assert.equal(attempts,1);
 await p.pollLimits();assert.equal(attempts,1);
 now=31000;await p.pollLimits();assert.equal(attempts,2);
 assert.equal(btc.armed,false);assert.equal(btc.halted,false);
});

test('missing TP on an open position triggers a serialized audit on its monitor tick; shutdown fences later checks',async()=>{
 const btc=session('BTCUSDT'),p=portfolio(btc);let checks=0;
 btc.activeProtection={};btc.monitor=async()=>{btc.needsProtectionAudit=true;};
 btc.autoReconcile=async()=>{assert.ok(p.busy);checks++;return {status:'protected'};};
 await p.monitor();assert.equal(checks,1);assert.equal(btc.needsProtectionAudit,false);
 p.reconciliationStopped=true;
 await p.monitor();await p.reconcileAll();
 assert.equal(checks,1);
});

test('reconnect audits each available symbol before attempting the next peer, even if one connection fails',async()=>{
 const btc=session('BTCUSDT'),near=session('NEARUSDT'),offline=session('ETHUSDT'),xau=session('XAUUSDT');
 btc.api={key:'mock-key',secret:'mock-secret'};near.api={...btc.api};offline.api=null;xau.api=null;
 const p=portfolio(btc,[near,offline,xau]),calls=[];
 offline.connect=async()=>{calls.push('connect ETHUSDT');throw Error('offline');};
 xau.connect=async()=>{calls.push('connect XAUUSDT');xau.api={...btc.api};};
 await assert.rejects(p.connectPeers(async s=>{assert.ok(s.api);calls.push('audit '+s.symbol);}),/offline/);
 assert.deepEqual(calls,['audit NEARUSDT','connect ETHUSDT','connect XAUUSDT','audit XAUUSDT']);
});
