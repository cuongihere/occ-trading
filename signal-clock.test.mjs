import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrowserFutures} from './futures-browser-service.mjs';
import {UnifiedPortfolio} from './unified-portfolio.mjs';

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const signalAt=1_800_000_000_000;
function fixture(t,{hostSkewMs=0,ageMs=100}={}){
 const dir=mkdtempSync(join(tmpdir(),'occ-signal-clock-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 let exchangeTime=signalAt+ageMs,localTime=exchangeTime+hostSkewMs,monotonicTime=10000;
 const btc=new BrowserFutures({dataDir:dir,credentialVault:{exists:()=>false,load:()=>null,save:()=>{},delete:()=>{}}});
 const p=new UnifiedPortfolio({dataDir:dir,btc,clock:()=>localTime,monotonicClock:()=>monotonicTime,
  publicGet:async()=>{throw Error('No network allowed in signal clock tests');}});
 const peer=p.createPeer('XAUUSDT');peer.armed=true;
 const feed={symbol:'XAUUSDT',generation:1,state:'live',healthy:()=>true,now:()=>exchangeTime};
 p.attachMarket('XAUUSDT',{feed,engine:{ready:true},quote:{}});
 const dispatched=[];
 peer.signal=async(signal,healthy,quoteProvider,assertCurrent)=>{
  assertCurrent?.();dispatched.push(signal);
 };
 const signal={id:'XAUUSDT:15m:'+signalAt+':SHORT',symbol:'XAUUSDT',side:'SHORT',eligible:true,
  time:signalAt,barTime:signalAt-900000,observedAt:exchangeTime,candleClose:4100,triggerPrice:4101};
 const send=(value=signal)=>p.handleSignal('XAUUSDT',value,()=>feed.healthy());
 const advance=({exchange=0,local=0,monotonic=0})=>{exchangeTime+=exchange;localTime+=local;monotonicTime+=monotonic;};
 return {p,peer,feed,signal,send,advance,dispatched};
}

for(const hostSkewMs of [-300000,-30000,30000,300000]){
 test('Fresh exchange signal survives host clock skew '+hostSkewMs+'ms',async t=>{
  const {peer,send,dispatched}=fixture(t,{hostSkewMs});
  await send();
  assert.equal(dispatched.length,1,'Host wall-clock offset must not reject a fresh Binance candle');
  const event=peer.events.find(e=>e.type==='SIGNAL_DETECTED');
  assert.equal(event.signalDelayMs,100,'Signal delay must compare times from the same exchange clock');
 });
}

test('A genuinely future exchange signal remains rejected even if the host clock makes it look recent',async t=>{
 const {peer,send,dispatched}=fixture(t,{ageMs:-6000,hostSkewMs:6100});
 await send();
 assert.equal(dispatched.length,0);
 assert.match(peer.events.at(-1).message,/Thời gian tín hiệu không hợp lệ/);
});

test('A genuinely expired exchange signal remains rejected even if the host clock makes it look recent',async t=>{
 const {peer,send,dispatched}=fixture(t,{ageMs:120001,hostSkewMs:-119901});
 await send();
 assert.equal(dispatched.length,0);
 assert.match(peer.events.at(-1).message,/120/);
});

test('An invalid exchange clock fails closed instead of falling back to a plausible host clock',async t=>{
 const {feed,peer,send,dispatched}=fixture(t);
 feed.now=()=>NaN;
 await send();
 assert.equal(dispatched.length,0);
 assert.match(peer.events.at(-1).message,/Thời gian tín hiệu không hợp lệ/);
});

test('Signal age is checked again after waiting in the execution queue',async t=>{
 const {p,peer,send,advance,dispatched}=fixture(t,{hostSkewMs:-30000});
 const started=deferred(),release=deferred();
 const blocker=p.serial(async()=>{started.resolve();await release.promise;});
 await started.promise;
 const pending=send();
 try{
  assert.equal(peer.events.at(-1).type,'SIGNAL_QUEUED');
  advance({exchange:121000,local:121000,monotonic:121000});
 }finally{release.resolve();}
 await blocker;await pending;
 assert.equal(dispatched.length,0);
 assert.match(peer.events.at(-1).message,/120/);
});

test('A fresh queued signal remains valid when the host clock was already offset',async t=>{
 const {p,peer,send,advance,dispatched}=fixture(t,{hostSkewMs:300000});
 const started=deferred(),release=deferred();
 const blocker=p.serial(async()=>{started.resolve();await release.promise;});
 await started.promise;
 const pending=send();
 try{
  assert.equal(peer.events.at(-1).type,'SIGNAL_QUEUED');
  advance({exchange:500,local:500,monotonic:500});
 }finally{release.resolve();}
 await blocker;await pending;
 assert.equal(dispatched.length,1);
});

for(const localChange of [0,-300000]){
 test('Elapsed queue time expires a signal despite a frozen exchange clock and host adjustment '+localChange+'ms',async t=>{
  const {p,peer,send,advance,dispatched}=fixture(t,{hostSkewMs:-30000});
  const started=deferred(),release=deferred();
  const blocker=p.serial(async()=>{started.resolve();await release.promise;});
  await started.promise;
  const pending=send();
  try{
   assert.equal(peer.events.at(-1).type,'SIGNAL_QUEUED');
   advance({local:localChange,monotonic:121000});
  }finally{release.resolve();}
  await blocker;await pending;
  assert.equal(dispatched.length,0,'Wall-clock changes must not reset the lifetime of a queued signal');
  assert.match(peer.events.at(-1).message,/120/);
 });
}

test('A forward host-clock correction does not falsely expire a fresh queued signal or inflate queue delay',async t=>{
 const {p,peer,send,advance,dispatched}=fixture(t,{hostSkewMs:-30000});
 const started=deferred(),release=deferred();
 const blocker=p.serial(async()=>{started.resolve();await release.promise;});
 await started.promise;
 const pending=send();
 try{
  assert.equal(peer.events.at(-1).type,'SIGNAL_QUEUED');
  advance({exchange:500,local:300500,monotonic:500});
 }finally{release.resolve();}
 await blocker;await pending;
 assert.equal(dispatched.length,1);
 assert.equal(peer.events.find(e=>e.type==='SIGNAL_DISPATCH').queueWaitMs,500);
});

test('A broken elapsed-time clock cannot make a queued signal eligible',async t=>{
 const {p,peer,send,advance,dispatched}=fixture(t);
 const started=deferred(),release=deferred();
 const blocker=p.serial(async()=>{started.resolve();await release.promise;});
 await started.promise;
 const pending=send();
 try{
  assert.equal(peer.events.at(-1).type,'SIGNAL_QUEUED');
  advance({monotonic:-1});
 }finally{release.resolve();}
 await blocker;await pending;
 assert.equal(dispatched.length,0);
 assert.match(peer.events.at(-1).message,/Thời gian tín hiệu không hợp lệ/);
});

test('Signal age is rechecked after peer-account verification',async t=>{
 const {p,peer,send,advance,dispatched}=fixture(t);
 p.inspectPeers=async()=>{advance({exchange:121000,local:121000,monotonic:121000});};
 await send();
 assert.equal(dispatched.length,0);
 assert.match(peer.events.at(-1).message,/120/);
});

test('The final submission guard uses the same exchange age as the queue gate',async t=>{
 const {peer,send,advance,dispatched}=fixture(t,{hostSkewMs:-30000});
 let reachedPreflight=false;
 peer.signal=async(signal,healthy,quoteProvider,assertCurrent)=>{
  reachedPreflight=true;
  advance({exchange:121000,local:121000,monotonic:121000});
  assertCurrent();dispatched.push(signal);
 };
 await assert.rejects(send,/120/);
 assert.equal(reachedPreflight,true,'A fresh signal must pass the initial clock check');
 assert.equal(dispatched.length,0,'An expired signal must not submit after a slow preflight');
});

test('An expired signal cannot be replayed by correcting the clock and delivering it again',async t=>{
 const {send,advance,dispatched}=fixture(t,{ageMs:121000});
 await send();
 advance({exchange:-120900,local:-120900});
 await send();
 assert.equal(dispatched.length,0);
});
