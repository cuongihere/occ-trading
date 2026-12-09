import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';
import {settleProtectiveExit,recoverProtectiveExit} from './futures-protective-close.mjs';

function fixture(t,{side='LONG',reason='MISSING'}={}){
 const dir=mkdtempSync(join(tmpdir(),'occ-final-tp-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50}));
 const entry={symbol:'NEARUSDT',orderId:'101',clientPrefix:'OCCM-1234567890abcd',side,qty:1,entryPrice:2};
 const target=(side==='LONG')===(reason!=='STOP_MISSING')?2.1:1.9;
 const data={price:target,quoteTime:100000,now:100000,qty:.34,sent:[],registered:[],logs:[]};
 const s={symbol:entry.symbol,environment:'production',busy:true,filters:{stepSize:.01,tickSize:.01,minQty:.01,maxQty:5000},
  intentPath:join(dir,'intent.json'),protectionPath:join(dir,'protection.json'),assertNoPendingStepStop(){},
  saveIntent:body=>writeFileSync(s.intentPath,JSON.stringify(body)),
  inspect:async()=>({symbol:s.symbol,positionSourcesAgree:true,dualSidePosition:false,positionBTC:data.qty,accountPositionBTC:data.qty,entryPrice:entry.entryPrice,openOrders:0}),
  log:(type,message)=>data.logs.push({type,message}),registerRealOrder:record=>data.registered.push(record)};
 const intent=()=>JSON.parse(readFileSync(s.intentPath,'utf8'));
 s.saveIntent({phase:'PROTECTED',clientId:entry.clientPrefix,orderId:entry.orderId});
 new ProtectionCheckpoint(s.protectionPath).save({phase:'PROTECTED',entry});
 s.api={exchangeNow:()=>data.now,get:async(path,p)=>{
  assert.equal(p.symbol,s.symbol);
  if(path==='/fapi/v1/ticker/price')return {symbol:s.symbol,price:data.price,time:data.quoteTime};
  assert.equal(path,'/fapi/v1/order');assert.equal(p.origClientOrderId,intent().closeId);
  if(!data.order||data.hideOrder)throw Error('Binance GET /fapi/v1/order HTTP 400 (code -2013)');
  return {...data.order};
 },post:async(path,p)=>{
  assert.equal(path,'/fapi/v1/order');
  assert.equal(intent().phase,'PROTECTIVE_MARKET_SENDING');assert.equal(intent().closeId,p.newClientOrderId);
  data.sent.push(p);
  data.order={...p,orderId:201+data.sent.length,clientOrderId:p.newClientOrderId,origQty:p.quantity,executedQty:p.quantity,
   avgPrice:target,reduceOnly:true,closePosition:false,status:'FILLED'};
  data.qty=0;
  if(data.loseAck)throw Error('outcome unknown');return data.order;
 }};
 const proof={entryOrderId:entry.orderId,remainingQty:.34,triggerPrice:target,reason};
 const args={entry,remainingQty:.34,triggerPrice:target,reason,verify:async()=>({...proof})};
 return {s,data,args,intent,proof};
}
for(const side of ['LONG','SHORT']){
 test(side+' proven missing final target closes its exact remainder once while price is still at target',async t=>{
  const {s,data,args,intent}=fixture(t,{side});
  assert.equal(await settleProtectiveExit(s,args),true);
  assert.equal(data.sent.length,1);
  assert.deepEqual([data.sent[0].quantity,data.sent[0].reduceOnly,data.sent[0].side],
   ['0.34','true',side==='LONG'?'SELL':'BUY']);
  assert.equal(data.registered[0].role,'TP3');
  assert.equal(intent().phase,'PROTECTED');
 });
}
test('historical touch without current TP3 price, stale quotes, changed position or wrong entry never issue a close',async t=>{
 const {s,data,args,proof}=fixture(t);
 data.price=2;
 assert.equal(await settleProtectiveExit(s,args),false);
 data.price=args.triggerPrice;data.quoteTime-=10000;
 await assert.rejects(settleProtectiveExit(s,args),/đã cũ/);
 data.quoteTime=data.now;
 await assert.rejects(settleProtectiveExit(s,{...args,verify:async()=>({...proof,remainingQty:.33})}),/đã thay đổi/);
 await assert.rejects(settleProtectiveExit(s,{...args,verify:async()=>{data.now+=6000;return proof;}}),/quá hạn/);
 await assert.rejects(settleProtectiveExit(s,{...args,entry:{...args.entry,orderId:'102'}}),/checkpoint/);
 assert.deepEqual(data.sent,[]);
});
test('confirmed TP3 fill with owned residual recovers its MARKET by saved ID after a lost ACK, without resubmission',async t=>{
 const {s,data,args,intent}=fixture(t,{reason:'FILLED'});
 data.price=1.75;data.loseAck=true;data.hideOrder=true;
 await assert.rejects(settleProtectiveExit(s,args),/-2013/);
 assert.equal(intent().phase,'PROTECTIVE_MARKET_SENDING');
 await assert.rejects(settleProtectiveExit(s,args),/chưa rõ/);
 const restored={...s};data.hideOrder=false;
 assert.equal(await recoverProtectiveExit(restored),true);
 assert.equal(data.sent.length,1);assert.equal(intent().protectiveExitFill.orderId,'202');
});
test('partially filled close or wrong side response leaves journal available for read-only reconciliation',async t=>{
 const {s,data,args,intent}=fixture(t);data.hideOrder=true;
 await assert.rejects(settleProtectiveExit(s,args));
 data.hideOrder=false;data.order.status='PARTIALLY_FILLED';data.order.executedQty='0.01';
 await assert.rejects(recoverProtectiveExit(s),/FILLED/);
 data.order.status='FILLED';data.order.executedQty='0.34';data.order.side='BUY';
 await assert.rejects(recoverProtectiveExit(s),/khác lệnh/);
 assert.equal(intent().phase,'PROTECTIVE_MARKET_SENDING');assert.equal(data.registered.length,0);assert.equal(data.sent.length,1);
});
test('a ledger write failure cannot strand verified flat cleanup',async t=>{
 const {s,data,args,intent}=fixture(t);s.registerRealOrder=()=>{throw Error('Ledger busy');};
 assert.equal(await settleProtectiveExit(s,args),true);assert.equal(intent().phase,'PROTECTED');
 assert.equal(intent().protectiveExitFill.orderId,'202');assert.ok(data.logs.some(l=>l.type==='HISTORY_ERROR'));
});

test('signed native TP3 fill with TP1/2 still on Binance closes the owned residue, then cleans all three orphans',async t=>{
 const {steppedTrade}=await import('./test-support/step-stop-exchange.mjs');
 const {s,state,api,fillLeg}=await steppedTrade(t,{enabled:false}),entry=state.entry;
 const child=fillLeg('TP3'),remaining=state.qty;
 assert.ok(remaining>0);
 const rows=[entry,child].map((order,i)=>({symbol:s.symbol,positionSide:'BOTH',side:order.side,id:101+i,
  orderId:order.orderId,qty:order.executedQty,time:Date.now()}));
 const normal=api.fetchFn;
 api.fetchFn=async(url,opt)=>{
  const u=new URL(url);
  if(u.pathname==='/fapi/v1/userTrades'){
   const selected=u.searchParams.has('orderId')?rows.filter(r=>String(r.orderId)===u.searchParams.get('orderId')):rows;
   return {ok:true,status:200,json:async()=>structuredClone(selected)};
  }
  return normal(url,opt);
 };
 const start=state.calls.length;
 await s.monitor();assert.equal(s.needsProtectionAudit,true);
 const result=await s.autoReconcile();
 assert.equal(result.status,'clean',s.error||JSON.stringify(result));assert.equal(state.qty,0);
 const mutations=state.calls.slice(start).filter(c=>['POST','DELETE'].includes(c.method));
 const close=mutations.filter(x=>x.method==='POST');
 assert.equal(close.length,1);
 assert.equal(close[0].p.reduceOnly,'true');assert.equal(Number(close[0].p.quantity),remaining);
 assert.equal(mutations.filter(x=>x.method==='DELETE').length,3);
 assert.deepEqual(state.algos,[]);assert.equal(s.halted,false);assert.equal(s.activeProtection,null);
});

for(const side of ['LONG','SHORT']){
 test(side+' missing SL closes only on the adverse side of its verified saved trigger',async t=>{
  const {s,data,args,intent}=fixture(t,{side,reason:'STOP_MISSING'});
  data.price=2;assert.equal(await settleProtectiveExit(s,args),false);assert.equal(data.sent.length,0);
  data.price=args.triggerPrice+(side==='LONG'?-.02:.02);
  assert.equal(await settleProtectiveExit(s,args),true);assert.equal(data.sent.length,1);
  assert.equal(data.registered[0].role,'SL');assert.equal(intent().protectiveExitFill.role,'SL');
 });
}
test('a confirmed terminal close with zero execution returns to a fresh ownership audit without a second POST',async t=>{
 const {s,data,args,intent}=fixture(t,{reason:'STOP_MISSING'});data.hideOrder=true;
 await assert.rejects(settleProtectiveExit(s,args));data.hideOrder=false;
 data.order.status='EXPIRED';data.order.executedQty='0';data.qty=.34;
 await assert.rejects(recoverProtectiveExit(s),/0 khớp/);
 assert.equal(intent().phase,'PROTECTED');assert.equal(data.sent.length,1);assert.deepEqual(data.registered,[]);
});

test('only a public price problem is eligible for an exchange-side STOP fallback',async t=>{
 const {s,data,args}=fixture(t,{reason:'STOP_MISSING'});
 const get=s.api.get;s.api.get=async()=>{throw Error('ticker temporarily unavailable');};
 await assert.rejects(settleProtectiveExit(s,args),{code:'OCC_QUOTE_UNAVAILABLE'});
 s.api.get=get;data.quoteTime-=9000;
 await assert.rejects(settleProtectiveExit(s,args),{code:'OCC_QUOTE_UNAVAILABLE'});
 data.quoteTime=data.now;
 const changed=Error('foreign fill discovered');
 await assert.rejects(settleProtectiveExit(s,{...args,verify:async()=>{throw changed;}}),e=>e===changed&&e.code===undefined);
 assert.deepEqual(data.sent,[]);
});

test('terminal partially filled MARKET advances once to signed reconciliation only after its fills and residual agree',async t=>{
 const {s,data,args,intent}=fixture(t,{reason:'STOP_MISSING'});
 data.hideOrder=true;await assert.rejects(settleProtectiveExit(s,args));data.hideOrder=false;
 const orderId=String(data.order.orderId),clientId=intent().closeId;
 data.order.status='EXPIRED';data.order.executedQty='.1';data.qty=.24;
 const get=s.api.get;
 const trade={symbol:s.symbol,id:303,orderId,side:'SELL',positionSide:'BOTH',qty:'.1'};
 let trades=[{...trade,qty:'.01'}];
 s.api.get=async(path,p)=>{
  if(path!=='/fapi/v1/userTrades')return get(path,p);
  assert.deepEqual(p,{symbol:s.symbol,orderId,limit:1000});return trades;
 };
 await assert.rejects(recoverProtectiveExit(s),/các lần khớp/);
 assert.equal(intent().phase,'PROTECTIVE_MARKET_SENDING');assert.equal(data.registered.length,0);
 trades=[trade];data.qty=.34;
 await assert.rejects(recoverProtectiveExit(s),/vị thế còn lại/);
 data.qty=.24;await assert.rejects(recoverProtectiveExit(s),{code:'OCC_EXIT_PARTIAL'});
 assert.equal(intent().phase,'PROTECTED');assert.deepEqual(intent().protectivePartialFills,[
  {role:'SL',reason:'STOP_MISSING',triggerPrice:args.triggerPrice,orderId,clientId,quantity:.34,executedQty:.1}
 ]);
 assert.equal(data.sent.length,1);assert.equal(data.registered.length,1);
 // The first MARKET really executed after the adverse SL trigger. Its residual
 // gets a new order ID, quantity and signed proof, even if the price recovered.
 data.price=3;data.quoteTime=0;
 const resumed={...args,remainingQty:.24,reason:'PARTIAL_STOP',verify:async()=>({
  entryOrderId:args.entry.orderId,remainingQty:.24,triggerPrice:args.triggerPrice,reason:'PARTIAL_STOP'
 })};
 await assert.rejects(settleProtectiveExit(s,{...resumed,remainingQty:.25}),/khối lượng/);
 assert.equal(await settleProtectiveExit(s,resumed),true);
 assert.equal(data.sent.length,2);assert.equal(Number(data.sent[1].quantity),.24);
 assert.notEqual(data.sent[1].newClientOrderId,clientId);
 assert.equal(intent().protectiveExitFill.role,'SL');assert.equal(intent().protectiveExitFill.orderId,'203');
});
