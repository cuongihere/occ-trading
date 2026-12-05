import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';
import {BrowserFutures} from './futures-browser-service.mjs';

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const flat={symbol:'XAUUSDT',dualSidePosition:false,positionSourcesAgree:true,accountPositionBTC:0,positionBTC:0,openOrders:0,openAlgos:0};
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'occ-reconcile-lock-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const s=new BrowserFutures({dataDir:dir,symbol:'XAUUSDT',
  credentialVault:{exists:()=>false,load:()=>null,save:()=>{},delete:()=>{}}});
 const calls=[];
 const api={close(){calls.push('CLOSE');},async get(path){
  calls.push(path);
  if(path==='/fapi/v1/openAlgoOrders')return [];
  throw Error('Unexpected mocked request '+path);
 },async post(){throw Error('No order POST allowed');},async del(){throw Error('No order DELETE allowed');}};
 s.api=api;s.environment='production';s.account={...flat};s.halted=true;
 s.inspect=async()=>({...flat});
 return {s,api,calls};
}

test('Explicit pending reconciliation retains one busy lock through final verification and excludes other routes',async t=>{
 const {s,api,calls}=fixture(t),pendingEntered=deferred(),releasePending=deferred(),
  flatEntered=deferred(),releaseFlat=deferred();
 s.pendingLimit={clientId:'OCCM-0123456789abcd',orderId:'26424241958'};
 let pendingCalls=0;
 s.monitorPendingLimit=async options=>{
  pendingCalls++;assert.equal(s.busy,true);
  assert.deepEqual(options,{cancelNow:true,allowClosedPosition:true});
  pendingEntered.resolve();await releasePending.promise;
  s.pendingLimit=null;
 };
 s.inspect=async()=>{
  assert.equal(s.busy,true);flatEntered.resolve();await releaseFlat.promise;
  return {...flat};
 };
 const work=s.checkBinanceAndReconcile();work.catch(()=>{});
 await pendingEntered.promise;
 try{
  assert.equal(s.busy,true);
  await assert.rejects(()=>s.checkBinanceAndReconcile(),/đối soát/);
  await assert.rejects(()=>s.arm('CHAP NHAN BTC FUTURES',3656.55),/xử lý|LIMIT/);
  await assert.rejects(()=>s.cancelOpenLimit(),/xử lý|kết nối/);
  await s.pollLimit();assert.equal(pendingCalls,1,'Background polling must not enter the explicit operation');
  releasePending.resolve();await flatEntered.promise;
  assert.equal(s.pendingLimit,null);assert.equal(s.busy,true);
  await assert.rejects(()=>s.checkBinanceAndReconcile(),/đối soát/);
  assert.throws(()=>s.close(),/ngắt API/);
  assert.equal(s.api,api);assert.equal(calls.includes('CLOSE'),false);
 }finally{releasePending.resolve();releaseFlat.resolve();}
 await work;
 assert.equal(s.busy,false);assert.equal(s.armed,false);assert.equal(s.halted,false);
 assert.equal(s.recoveryStatus,'recovered');
 assert.equal(JSON.parse(readFileSync(s.intentPath,'utf8')).phase,'CLEARED');
});

for(const method of ['reconcileFlat','reconcileVerifiedClosedPosition'])test(
 'Nested '+method+' cannot release the outer reconciliation lock',async t=>{
 const {s}=fixture(t),finished=deferred(),release=deferred();
 if(method==='reconcileVerifiedClosedPosition'){
  const prefix='OCCM-0123456789abcd';
  s.previousProtection={phase:'PROTECTED',inFlight:null,
   entry:{symbol:'XAUUSDT',side:'LONG',clientPrefix:prefix,orderId:'26424241958'},
   stop:{role:'SL',id:'101',clientId:prefix+'-SL'},
   tps:[{role:'TP1',id:'102',clientId:prefix+'-TP1'}]};
  new ProtectionCheckpoint(s.protectionPath).save(s.previousProtection);
  s.saveIntent({phase:'PROTECTED',clientId:prefix,orderId:'26424241958'});
 }
 const original=s[method].bind(s);
 s[method]=async options=>{
  assert.deepEqual(options,{internalLock:true});
  await original(options);
  finished.resolve();await release.promise;
 };
 const work=s.checkBinanceAndReconcile();work.catch(()=>{});
 await finished.promise;
 try{
  assert.equal(s.busy,true,'Only the outer owner may release the operation lock');
  await assert.rejects(()=>s.arm('CHAP NHAN BTC FUTURES',3656.55),/xử lý|LIMIT/);
  await assert.rejects(()=>s.checkBinanceAndReconcile(),/đối soát/);
 }finally{release.resolve();}
 await work;assert.equal(s.busy,false);assert.equal(s.armed,false);
});

for(const changed of ['busy','connecting','armed'])test(
 'Reconciliation rechecks '+changed+' after saved connection restoration without stealing another operation',async t=>{
 const {s,api}=fixture(t),entered=deferred(),release=deferred();
 s.api=null;s.account=null;
 let inspectCalls=0;s.inspect=async()=>{inspectCalls++;return {...flat};};
 s.restoreSavedConnection=async()=>{
  entered.resolve();await release.promise;
  s.api=api;s.account={...flat};s[changed]=true;
 };
 const work=s.checkBinanceAndReconcile();work.catch(()=>{});
 await entered.promise;release.resolve();
 await assert.rejects(work,/đối soát|OFF/);
 assert.equal(s[changed],true,'A rejected attempt must not clear someone else’s state');
 assert.equal(inspectCalls,0);assert.equal(s.recoveryStatus,'idle');
});

test('Two routes returning from the same restoration cannot both start explicit reconciliation',async t=>{
 const {s,api}=fixture(t),restore=deferred(),inspectEntered=deferred(),releaseInspect=deferred();
 s.api=null;s.account=null;
 s.restoreSavedConnection=async()=>{await restore.promise;s.api=api;s.account={...flat};};
 let reads=0;
 s.inspect=async()=>{reads++;inspectEntered.resolve();await releaseInspect.promise;return {...flat};};
 const first=s.checkBinanceAndReconcile(),second=s.checkBinanceAndReconcile();
 first.catch(()=>{});second.catch(()=>{});restore.resolve();
 await inspectEntered.promise;
 try{
  await assert.rejects(second,/đối soát/);
  assert.equal(reads,1);assert.equal(s.busy,true);
 }finally{releaseInspect.resolve();}
 await first;assert.equal(s.busy,false);
});

test('Failed final verification after pending clears leaves AUTO OFF and safety HALT, releasing only its own lock',async t=>{
 const {s}=fixture(t);
 s.halted=false;s.pendingLimit={clientId:'OCCM-0123456789abcd',orderId:'26424241958'};
 s.monitorPendingLimit=async()=>{assert.equal(s.busy,true);s.pendingLimit=null;};
 s.inspect=async()=>{throw Error('XAUUSDT signed final read unavailable');};
 await assert.rejects(()=>s.checkBinanceAndReconcile(),/XAUUSDT signed final read unavailable/);
 assert.equal(s.pendingLimit,null);assert.equal(s.armed,false);assert.equal(s.halted,true);
 assert.equal(s.busy,false);assert.equal(s.recoveryStatus,'manual_required');
 assert.match(s.error,/XAUUSDT/);
 assert.equal(s.events.some(e=>e.type==='RECOVERED'),false);
});

test('Generic reconciliation reports the actual symbol on a verified non-flat account',async t=>{
 const {s}=fixture(t);s.halted=false;s.inspect=async()=>({...flat,positionBTC:.273});
 await assert.rejects(()=>s.checkBinanceAndReconcile(),error=>{
  assert.match(error.message,/XAUUSDT/);assert.doesNotMatch(error.message,/BTCUSDT/);return true;
 });
 assert.equal(s.halted,true);assert.equal(s.armed,false);assert.equal(s.busy,false);
});

test('Direct reconcileFlat retains its original standalone lock ownership',async t=>{
 const {s}=fixture(t),entered=deferred(),release=deferred();
 s.inspect=async()=>{entered.resolve();await release.promise;return {...flat};};
 const work=s.reconcileFlat();
 await entered.promise;
 try{assert.equal(s.busy,true);await assert.rejects(()=>s.reconcileFlat(),/đối soát/);}
 finally{release.resolve();}
 await work;assert.equal(s.busy,false);assert.equal(s.halted,false);
});

for(const flag of ['busy','connecting'])test(
 'Disconnect during '+flag+' fails before disarm, API closure, or account deletion',t=>{
 const {s,api,calls}=fixture(t);s[flag]=true;s.armed=true;
 const epoch=s.armEpoch,account=s.account;
 assert.throws(()=>s.close(),/XAUUSDT|ngắt API/);
 assert.equal(s.armed,true);assert.equal(s.armEpoch,epoch);
 assert.equal(s.api,api);assert.equal(s.account,account);assert.equal(calls.includes('CLOSE'),false);
 s[flag]=false;s.close();
 assert.equal(s.armed,false);assert.equal(s.api,null);assert.equal(s.account,null);
 assert.equal(calls.filter(x=>x==='CLOSE').length,1);
});
