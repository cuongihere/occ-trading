import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {steppedTrade} from './test-support/step-stop-exchange.mjs';
import {advanceStepStop,readStepStopIntent} from './futures-step-stop.mjs';

const recover=(s,explicit=false)=>advanceStepStop(s,{recoverOnly:true,retryConfirmedCancel:explicit});
const writes=(fx,since)=>fx.state.calls.slice(since).filter(c=>['POST','DELETE'].includes(c.method));
const original=fx=>fx.s.activeProtection.stop;
function ageOut(s){
 const now=s.api.exchangeNow.bind(s.api);
 s.api.exchangeNow=()=>now()+30000;
}
function afterNextPost(fx,after){
 const api=fx.s.api,post=api.post.bind(api);
 api.post=async(...args)=>{
  api.post=post;
  const ack=await post(...args);await after(ack);return ack;
 };
}

test('TP2 filling during the TP1 stop transition keeps continuous coverage and advances on next observation',async t=>{
 const fx=await steppedTrade(t),{s}=fx,start=fx.state.calls.length;
 const tp1=fx.findLeg('TP1').triggerPrice;
 fx.fillLeg('TP1');afterNextPost(fx,()=>fx.fillLeg('TP2'));
 assert.equal(await advanceStepStop(s),true);
 assert.equal(original(fx).step,1);
 assert.ok(original(fx).qty>Math.abs(fx.state.qty),'SL1 still covers the reduced position');
 assert.equal(await advanceStepStop(s),true);
 assert.equal(original(fx).step,2);assert.equal(original(fx).triggerPrice,Number(tp1));
 assert.deepEqual(writes(fx,start).map(c=>c.method),['POST','DELETE','POST','DELETE']);
});

test('If the quote crosses back before the old STOP is removed, rollback cancels only the new STOP',async t=>{
 const fx=await steppedTrade(t),{s,state}=fx,start=state.calls.length;
 const old=original(fx);
 fx.fillLeg('TP1');afterNextPost(fx,()=>{state.marketPrice=old.triggerPrice+.01;});
 assert.equal(await advanceStepStop(s),true);
 assert.equal(original(fx).id,old.id);assert.equal(fx.findLeg('SL').algoId,Number(old.id));
 const ops=writes(fx,start);
 assert.deepEqual(ops.map(c=>c.method),['POST','DELETE']);
 assert.equal(ops[1].p.algoId,String(ops[0].response.algoId));
 assert.equal(s.activeProtection.stepStop.blockedStage,1);
 assert.equal(readStepStopIntent(s),null);await advanceStepStop(s);
 assert.equal(writes(fx,start).length,2);
});

test('Lost replacement ACK is recovered by signed client Algo ID without a second STOP submission',async t=>{
 const fx=await steppedTrade(t),{s,state}=fx,start=state.calls.length;
 fx.fillLeg('TP1');
 afterNextPost(fx,()=>{throw Error('uncertain placement');});
 await assert.rejects(advanceStepStop(s),/uncertain placement/);
 assert.equal(readStepStopIntent(s).candidate.id,null);
 assert.deepEqual(writes(fx,start).map(c=>c.method),['POST']);
 // Discard the in-memory state to force a restart-style read of both files.
 s.previousProtection=JSON.parse(readFileSync(s.protectionPath,'utf8'));s.activeProtection=null;
 s.armed=false;
 await recover(s);
 assert.equal(s.armed,false);assert.equal(s.activeProtection,null);assert.equal(s.previousProtection.stop.step,1);
 assert.deepEqual(writes(fx,start).map(c=>c.method),['POST','DELETE']);
 assert.equal(readStepStopIntent(s),null);
});

for(const accepted of [true,false])test('Lost old STOP cancellation acknowledgement with exchange accepted='+accepted,async t=>{
 const fx=await steppedTrade(t),{s,api,state}=fx,start=state.calls.length;
 const old=original(fx),del=api.del.bind(api);let attempts=0;
 api.del=async(...args)=>{
  attempts++;
  if(attempts===1){
   if(accepted)await del(...args);
   throw Error('uncertain cancellation');
  }
  return del(...args);
 };
 fx.fillLeg('TP1');await assert.rejects(advanceStepStop(s),/uncertain cancellation/);
 assert.equal(readStepStopIntent(s).phase,'CANCELLING');
 if(!accepted){
  await assert.rejects(recover(s));assert.equal(attempts,1);
  await assert.rejects(recover(s,true));assert.equal(attempts,1,'Prior request could still be in flight');
  ageOut(s);await assert.rejects(recover(s));assert.equal(attempts,1);
 }
 await recover(s,true);
 assert.equal(attempts,accepted?1:2);
 assert.deepEqual(writes(fx,start).map(c=>c.method),['POST','DELETE']);
 assert.equal(writes(fx,start)[1].p.algoId,old.id);
 assert.equal(readStepStopIntent(s),null);assert.equal(original(fx).step,1);
});

test('An unreceived STOP submission can only clear after expiry and two signed FLAT reads, preserving owned residuals',async t=>{
 const fx=await steppedTrade(t),{s,state}=fx,start=state.calls.length;
 fx.fillLeg('TP1');s.api.post=async()=>{throw Error('outcome unknown before send');};
 await assert.rejects(advanceStepStop(s),/outcome unknown/);
 await assert.rejects(recover(s,true));assert.ok(readStepStopIntent(s));
 state.qty=0;
 const residual=state.algos.map(o=>o.algoId);assert.ok(residual.length);
 await assert.rejects(recover(s,true));assert.ok(readStepStopIntent(s));
 ageOut(s);const begin=state.calls.length;await recover(s);
 assert.deepEqual(state.algos.map(o=>o.algoId),residual);
 assert.ok(state.calls.slice(begin).filter(c=>c.path==='/fapi/v2/account').length>=2);
 assert.ok(state.calls.slice(begin).filter(c=>c.path==='/fapi/v1/algoOrder'&&c.response?.code===-2013).length>=2);
 assert.equal(readStepStopIntent(s),null);assert.deepEqual(writes(fx,start),[]);
});

test('Flat during a lost replacement ACK clears only the extra candidate, leaving primary to flat cleanup',async t=>{
 const fx=await steppedTrade(t),{s,state}=fx,start=state.calls.length,old=original(fx);
 fx.fillLeg('TP1');afterNextPost(fx,()=>{throw Error('lost placement ACK');});
 await assert.rejects(advanceStepStop(s));state.qty=0;
 await recover(s,true);
 assert.equal(readStepStopIntent(s),null);assert.equal(original(fx).id,old.id);
 const ops=writes(fx,start);assert.deepEqual(ops.map(c=>c.method),['POST','DELETE']);
 assert.equal(ops[1].p.algoId,String(ops[0].response.algoId));
 assert.ok(fx.findLeg('SL'));
});

test('A different historical TP child order or independently changed position cannot move the SL',async t=>{
 for(const corrupt of ['child symbol','child qty','foreign position','foreign outstanding Algo']){
  const fx=await steppedTrade(t),{s,state}=fx,old=original(fx),start=state.calls.length;
  const child=fx.fillLeg('TP1');
  if(corrupt==='child symbol')child.symbol='ETHUSDT';
  else if(corrupt==='child qty')child.origQty='1.000';
  else if(corrupt==='foreign position')state.qty=Number((state.qty+.001).toFixed(3));
  else state.algos.push({...fx.findLeg('TP2'),algoId:393939,clientAlgoId:'MANUAL'});
  try{await advanceStepStop(s);}catch(e){assert.match(e.message,/Dời SL/);}
  assert.equal(original(fx).id,old.id);assert.deepEqual(writes(fx,start),[],corrupt);
 }
});

test('A pending transition for another entry does not touch either stop on this position',async t=>{
 const fx=await steppedTrade(t),{s,state}=fx;
 fx.fillLeg('TP1');afterNextPost(fx,()=>{throw Error('lost ACK');});
 await assert.rejects(advanceStepStop(s));const durable=readStepStopIntent(s),start=state.calls.length;
 durable.entryOrderId='177';writeFileSync(s.stepStopPath,JSON.stringify(durable));
 await assert.rejects(recover(s,true),/checkpoint/);assert.deepEqual(writes(fx,start),[]);
});

test('A rejected filter/quantity preserves the primary stop while auth and 5xx stay unresolved',async t=>{
 for(const scenario of [
  {status:400,code:-1111,rejected:true},{status:400,code:-2010,rejected:true},
  {status:400,code:-4014,rejected:true},{status:400,code:-4023,rejected:true},
  {status:400,code:-4164,rejected:true},{status:400,code:-4130,rejected:true},
  {status:401,code:-2015,rejected:false},{status:503,code:-1007,rejected:false}
 ]){
  const fx=await steppedTrade(t),{s}=fx,old=original(fx);let attempts=0;
  fx.fillLeg('TP1');
  s.api.post=async()=>{attempts++;throw Error('Binance POST /fapi/v1/algoOrder HTTP '+scenario.status+
   ' (code '+scenario.code+') mock');};
  if(scenario.rejected){
   assert.equal(await advanceStepStop(s),true);assert.equal(readStepStopIntent(s),null);
   assert.equal(s.activeProtection.stepStop.blockedStage,1);await advanceStepStop(s);
  }else{
   await assert.rejects(advanceStepStop(s));assert.equal(readStepStopIntent(s).phase,'SUBMITTING');
   await assert.rejects(recover(s));
  }
  assert.equal(attempts,1);assert.equal(original(fx).id,old.id);
 }
});

test('A price retrace after an uncertain old-stop cancellation cannot remove the replacement',async t=>{
 const fx=await steppedTrade(t),{s,state,api}=fx,old=original(fx);
 fx.fillLeg('TP1');api.del=async()=>{throw Error('old cancellation uncertain');};
 await assert.rejects(advanceStepStop(s),/uncertain/);
 assert.equal(readStepStopIntent(s).phase,'CANCELLING');
 let deletes=0;api.del=async()=>{deletes++;};
 ageOut(s);state.marketPrice=old.triggerPrice+.01;
 await assert.rejects(recover(s,true),/giữ cả hai lệnh/);
 assert.equal(deletes,0);assert.ok(fx.findLeg('SL'));assert.ok(fx.findLeg('SL1'));
});

test('Two post-expiry absences can retire an unreceived candidate while the old STOP still covers an open position',async t=>{
 const fx=await steppedTrade(t),{s,state}=fx,old=original(fx),start=state.calls.length;
 fx.fillLeg('TP1');const qty=state.qty;
 s.api.post=async()=>{throw Error('submission lost');};
 await assert.rejects(advanceStepStop(s),/lost/);ageOut(s);
 state.qty=Number((qty-.001).toFixed(3));await assert.rejects(recover(s));
 assert.ok(readStepStopIntent(s),'A position reduction outside the evidenced TP cannot authorize recovery');
 state.qty=qty;const stop=fx.findLeg('SL');state.algos=state.algos.filter(o=>o!==stop);
 await assert.rejects(recover(s));assert.ok(readStepStopIntent(s));
 state.algos.push(stop);await recover(s);
 assert.equal(readStepStopIntent(s),null);assert.equal(original(fx).id,old.id);
 assert.equal(s.activeProtection.stepStop.blockedStage,1);assert.deepEqual(writes(fx,start),[]);
});

test('Both stepped STOP IDs bind the canonical entry after repaired original SL/TP use their own prefix',async t=>{
 const fx=await steppedTrade(t),{s,state}=fx;
 const cp=JSON.parse(readFileSync(s.protectionPath,'utf8')),canonical=cp.entry.clientPrefix;
 const repaired='OCCM-11111111111111';assert.notEqual(repaired,canonical);cp.entry.algoPrefix=repaired;
 for(const leg of [cp.stop,...cp.tps]){
  leg.clientId=repaired+'-'+leg.role;
  state.algos.find(a=>String(a.algoId)===leg.id).clientAlgoId=leg.clientId;
 }
 writeFileSync(s.protectionPath,JSON.stringify(cp));s.activeProtection=cp;
 for(const step of [1,2]){
  fx.fillLeg('TP'+step);await advanceStepStop(s);
  assert.equal(original(fx).clientId,canonical+'-SL'+step);
  assert.equal(fx.findLeg('SL'+step).clientAlgoId,canonical+'-SL'+step);
 }
 assert.equal(fx.findLeg('TP3').clientAlgoId,repaired+'-TP3');
});

for(const rollback of [false,true])for(const retrySucceeds of [false,true])test(
 'A dropped '+(rollback?'rollback':'original-stop')+' DELETE gets one verified in-session retry, accepted='+retrySucceeds,async t=>{
 const fx=await steppedTrade(t),{s,api,state}=fx,old=original(fx);
 fx.fillLeg('TP1');
 if(rollback)afterNextPost(fx,()=>{state.marketPrice=old.triggerPrice+.01;});
 const del=api.del.bind(api),attempts=[];
 api.del=async(path,params)=>{
  attempts.push(String(params.algoId));
  if(attempts.length===1||!retrySucceeds)throw Error('DELETE never arrived');
  return del(path,params);
 };
 await assert.rejects(advanceStepStop(s));assert.equal(attempts.length,1);
 await assert.rejects(recover(s,'auto'));assert.equal(attempts.length,1,'first request still within receive window');
 ageOut(s);await assert.rejects(recover(s));assert.equal(attempts.length,1,'ordinary recovery is read-only after a send');
 const target=attempts[0];assert.equal(target,rollback?String(fx.findLeg('SL1').algoId):old.id);
 if(retrySucceeds){
  await recover(s,'auto');assert.equal(readStepStopIntent(s),null);
  assert.equal(original(fx).id===old.id,rollback);
 }else{
  await assert.rejects(recover(s,'auto'),/never arrived/);
  assert.deepEqual(readStepStopIntent(s).autoRetriedCancelIds,[target],'retry budget recorded before HTTP');
  ageOut(s);await assert.rejects(recover(s,'auto'));
  assert.deepEqual(readStepStopIntent(s).autoRetriedCancelIds,[target]);
  assert.ok(fx.findLeg('SL'));assert.ok(fx.findLeg('SL1'));
 }
 assert.deepEqual(attempts,[target,target]);
});
