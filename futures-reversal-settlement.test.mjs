import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setup} from './test-support/xau-exchange.mjs';

const symbol='XAUUSDT';
const signal=side=>({id:'settlement-'+side,symbol,side,
 barTime:side==='LONG'?900000:1800000,candleClose:3656.55,crossPrice:3654.72,triggerPrice:3654.72});
const quote=()=>({symbol,live:true,lastPrice:3656.55,lastReceivedAt:Date.now()});
const writes=calls=>calls.filter(c=>['POST','DELETE'].includes(c.method));
const orderPosts=calls=>calls.filter(c=>c.method==='POST'&&c.path==='/fapi/v1/order');
const closePosts=calls=>orderPosts(calls).filter(c=>c.p.reduceOnly==='true');
const newEntries=calls=>orderPosts(calls).filter(c=>c.p.reduceOnly!=='true');
const intent=s=>JSON.parse(readFileSync(s.intentPath,'utf8'));

async function protectedLong(t){
 const fx=await setup(t,{allowMarketEntry:true});
 await fx.s.signal(signal('LONG'),true,quote);fx.fill();await fx.s.pollLimit();
 assert.equal(fx.s.activeProtection?.entry.side,'LONG',fx.s.error);
 assert.equal(fx.state.qty,.273);fx.s.setReverseOnSignal(true);
 return {...fx,start:fx.state.calls.length,oldAlgos:fx.state.algos.map(a=>({...a})),
  oldEntryId:fx.s.activeProtection.entry.orderId};
}

// Inject independent signed endpoint snapshots only after the accepted close.
// The mock exchange position is already zero; stale views must not authorize
// another MARKET close or removal of protective orders before agreement.
function settleSnapshots(fx,{riskLag=0,accountLag=0,riskValues=null,accountValues=null,
 foreignNormal=false,foreignAlgo=false,changedAlgoClient=false,
 blankRisk=false,missingAccountPosition=false}={}){
 const {s,state,api}=fx,original=api.fetchFn;
 const trace={risk:[],account:[],waits:[],prematureMutations:[],closeAccepted:false,newEntrySent:false};
 const value=(values,lag,index)=>values?(values[index]??values.at(-1)):(index<lag?.273:0);
 const twoFlat=()=>trace.risk.length>=2&&trace.account.length>=2&&
  trace.risk.slice(-2).every(q=>q===0)&&trace.account.slice(-2).every(q=>q===0);
 state.onCloseSent=()=>{
  trace.closeAccepted=true;
  if(foreignAlgo)state.algos.push({...fx.oldAlgos[0],algoId:99999999999,clientAlgoId:'MANUAL-FOREIGN'});
  if(changedAlgoClient)state.algos[0].clientAlgoId='MANUAL-REPLACEMENT';
 };
 s.reverseSettleWait=async ms=>{trace.waits.push(ms);};
 api.fetchFn=async(url,options)=>{
  const parsed=new URL(url),method=options.method,path=parsed.pathname;
  const p=Object.fromEntries(new URLSearchParams(method==='POST'?options.body:parsed.search));
  const afterClose=trace.closeAccepted&&!trace.newEntrySent;
  if(afterClose&&(method==='DELETE'||method==='POST')){
   if(!twoFlat())trace.prematureMutations.push({method,path,symbol:p.symbol,type:p.type,algoId:p.algoId});
   if(method==='POST'&&path==='/fapi/v1/order'&&p.reduceOnly!=='true')trace.newEntrySent=true;
  }
  const callIndex=state.calls.length;
  const response=await original(url,options);
  if(!afterClose||method!=='GET')return response;
  let body=await response.json();
  if(path==='/fapi/v3/positionRisk'){
   const qty=value(riskValues,riskLag,trace.risk.length);
   body=qty===0&&!blankRisk?[]:[{symbol,positionSide:'BOTH',positionAmt:blankRisk?'':String(qty),
    entryPrice:'3654.72',markPrice:'3656.55',unRealizedProfit:'0.07644000',
    liquidationPrice:'2934.12',marginAsset:'USDT',updateTime:Date.now()}];
   trace.risk.push(blankRisk?null:qty);
  }else if(path==='/fapi/v2/account'){
   const qty=value(accountValues,accountLag,trace.account.length);
   body.positions=body.positions.filter(row=>row.symbol!==symbol);
   if(!missingAccountPosition)body.positions.push({symbol,positionSide:'BOTH',positionAmt:String(qty)});
   trace.account.push(missingAccountPosition?null:qty);
  }else if(path==='/fapi/v1/openOrders'&&foreignNormal){
   body=[{symbol,orderId:99999999998,clientOrderId:'MANUAL-NORMAL',type:'LIMIT',
    positionSide:'BOTH',side:'BUY',status:'NEW',price:'3600.00',origQty:'0.010',executedQty:'0.000'}];
  }
  state.calls[callIndex].response=body;
  return {...response,json:async()=>body};
 };
 return trace;
}

function assertProtectedOpposite(fx,trace){
 const {s,state}=fx,calls=state.calls.slice(fx.start),mutations=writes(calls);
 assert.equal(s.halted,false,s.error);
 assert.equal(state.qty,-.273);
 assert.equal(s.activeProtection?.entry.symbol,symbol);
 assert.equal(s.activeProtection.entry.side,'SHORT');
 assert.equal(closePosts(calls).length,1,'Only one reduceOnly close is sent');
 assert.equal(newEntries(calls).length,1,'Only one opposite entry is sent');
 assert.deepEqual(orderPosts(calls).map(c=>[c.p.side,c.p.type,c.p.reduceOnly||'false']),[
  ['SELL','MARKET','true'],['SELL','MARKET','false']]);
 const deletes=mutations.filter(c=>c.method==='DELETE');
 assert.deepEqual(deletes.map(c=>String(c.p.algoId)).sort(),fx.oldAlgos.map(o=>String(o.algoId)).sort());
 assert.ok(deletes.every(c=>c.path==='/fapi/v1/algoOrder'&&c.p.symbol===symbol));
 assert.deepEqual(trace.prematureMutations,[],
  'Keep all protection and defer the opposite entry until two concordant signed FLAT snapshots');
 const entryAt=calls.indexOf(newEntries(calls)[0]);
 assert.ok(deletes.every(c=>calls.indexOf(c)<entryAt),'All old protection must clear before the opposite entry');
 const protection=calls.filter(c=>c.method==='POST'&&c.path==='/fapi/v1/algoOrder');
 assert.deepEqual(protection.map(c=>c.p.type),['STOP_MARKET',
  'TAKE_PROFIT_MARKET','TAKE_PROFIT_MARKET','TAKE_PROFIT_MARKET']);
 const stopAt=calls.indexOf(protection[0]),tpAt=calls.indexOf(protection[1]);
 assert.ok(calls.slice(stopAt+1,tpAt).some(c=>c.method==='GET'&&c.path==='/fapi/v1/openAlgoOrders'&&
  c.response?.some(o=>o.clientAlgoId===protection[0].p.clientAlgoId&&o.algoStatus==='NEW')));
 assert.equal(state.algos.length,4);
 assert.ok(state.algos.every(o=>!fx.oldAlgos.some(old=>old.algoId===o.algoId)));
 assert.equal(intent(s).phase,'PROTECTED');
}

function assertConfirmedCloseIdentity(fx,calls){
 const saved=intent(fx.s),request=closePosts(calls)[0];
 const close=[...fx.state.orders.values()].find(order=>order.clientOrderId===request.p.newClientOrderId);
 assert.equal(saved.phase,'REVERSE_CLOSE_FILLED');
 assert.equal(saved.closeId,request.p.newClientOrderId);
 assert.equal(saved.closeOrderId,String(close.orderId));
 assert.equal(saved.oldEntryId,String(fx.oldEntryId));
 assert.equal(saved.oldClientId,fx.s.activeProtection.entry.clientPrefix);
 assert.equal(saved.qty,Number(request.p.quantity));
}

for(const options of [{riskLag:1},{riskLag:3},{accountLag:3},{riskLag:3,accountLag:3}])test(
 'FILLED reversal close tolerates signed snapshot lag '+JSON.stringify(options)+' then reverses once',async t=>{
 const fx=await protectedLong(t),trace=settleSnapshots(fx,options);
 await fx.s.signal(signal('SHORT'),true,quote);
 assertProtectedOpposite(fx,trace);
 assert.ok(trace.waits.length>0,'Stale readbacks are settled using read-only waits');
 assert.ok(trace.risk.length>=Math.max(options.riskLag||0,options.accountLag||0)+2);
 assert.ok(trace.account.length>=Math.max(options.riskLag||0,options.accountLag||0)+2);
});

test('A zero snapshot followed by stale nonzero data is not sufficient to remove the old STOP',async t=>{
 const fx=await protectedLong(t),trace=settleSnapshots(fx,
  {riskValues:[0,.273,0,0],accountValues:[0,.273,0,0]});
 await fx.s.signal(signal('SHORT'),true,quote);
 assertProtectedOpposite(fx,trace);
 assert.ok(trace.risk.length>=4);assert.ok(trace.account.length>=4);
});

for(const options of [{riskLag:Infinity},{accountLag:Infinity}])test(
 'Persistently nonflat '+(options.riskLag?'positionRisk':'signed account')+' halts without deleting protection or opening opposite',
 {timeout:5000},async t=>{
 const fx=await protectedLong(t),trace=settleSnapshots(fx,options);
 await fx.s.signal(signal('SHORT'),true,quote);
 const calls=fx.state.calls.slice(fx.start);
 assert.equal(fx.s.halted,true,'Unsettled signed quantity cannot authorize reversal cleanup');
 assert.equal(closePosts(calls).length,1);assert.equal(newEntries(calls).length,0);
 assert.equal(calls.some(c=>c.method==='DELETE'),false);
 assert.deepEqual(fx.state.algos,fx.oldAlgos);
 assert.equal(fx.s.activeProtection?.entry.orderId,fx.oldEntryId);
 assert.ok(trace.risk.length>=2&&trace.risk.length<=12,'Retries remain bounded');
 assert.ok(trace.account.length>=2&&trace.account.length<=12,'Both signed sources are checked');
 assertConfirmedCloseIdentity(fx,calls);
});

for(const [label,options] of [
 ['foreign normal order',{foreignNormal:true}],
 ['foreign protective Algo',{foreignAlgo:true}],
 ['known Algo ID with changed client ownership',{changedAlgoClient:true}],
 ['blank positionRisk amount',{blankRisk:true}],
 ['missing own-symbol account row',{missingAccountPosition:true}]
])test('After reversal close, '+label+' blocks cleanup and never opens another position',async t=>{
 const fx=await protectedLong(t);settleSnapshots(fx,options);
 await fx.s.signal(signal('SHORT'),true,quote);
 const calls=fx.state.calls.slice(fx.start);
 assert.equal(fx.s.halted,true);
 assert.equal(closePosts(calls).length,1);assert.equal(newEntries(calls).length,0);
 assert.equal(calls.some(c=>c.method==='DELETE'),false,'Unverified state cannot authorize cancelling even owned protection');
 assert.ok(fx.oldAlgos.every(old=>fx.state.algos.some(o=>o.algoId===old.algoId)));
 assert.equal(fx.s.activeProtection?.entry.orderId,fx.oldEntryId);
 assertConfirmedCloseIdentity(fx,calls);
});

test('Lost reversal close ACK halts immediately and never sends a second close or automatic cleanup',async t=>{
 const fx=await protectedLong(t),trace=settleSnapshots(fx,{riskLag:3,accountLag:3});
 fx.state.loseCloseAck=true;
 await fx.s.signal(signal('SHORT'),true,quote);
 await fx.s.signal({...signal('SHORT'),id:'another-short',barTime:2700000},true,quote);
 const calls=fx.state.calls.slice(fx.start);
 assert.equal(fx.state.qty,0,'The first close reached the mock exchange despite its lost ACK');
 assert.equal(closePosts(calls).length,1);assert.equal(newEntries(calls).length,0);
 assert.equal(calls.some(c=>c.method==='DELETE'),false);
 assert.deepEqual(fx.state.algos,fx.oldAlgos);
 assert.equal(fx.s.halted,true);assert.equal(intent(fx.s).phase,'REVERSE_CLOSE_SENDING');
 assert.equal(trace.waits.length,0,'An unconfirmed mutation cannot enter the successful-close settlement flow');
 assert.equal(trace.risk.length,0);assert.equal(trace.account.length,0);
});

// Cancellation ACKs and openAlgo snapshots settle independently too. Preserve
// the exact canceled identity for its signed GET /algoOrder after disappearance.
function settleCancellation(fx,{lag=0,loseAck=false,remainActive=false,unknownQuery=false}={}){
 const {api,state}=fx,original=api.fetchFn,target=String(fx.oldAlgos[0].algoId);
 const canceled=new Map(),ghosts=new Map(),queries=[];
 let targetDeletes=0,ghostReads=0;
 api.fetchFn=async(url,options)=>{
  const u=new URL(url),method=options.method,path=u.pathname;
  const p=Object.fromEntries(new URLSearchParams(method==='POST'?options.body:u.search));
  if(method==='GET'&&path==='/fapi/v1/algoOrder'){
   queries.push({...p});
   const row=canceled.get(String(p.algoId))||state.algos.find(o=>String(o.algoId)===String(p.algoId));
   state.calls.push({method,path,p,response:row?{...row}:null});
   if(unknownQuery&&String(p.algoId)===target)throw Error('Individual cancellation query unavailable');
   if(!row)throw Error('Unknown individual mock Algo');
   return {ok:true,status:200,json:async()=>({...row})};
  }
  const removing=method==='DELETE'&&path==='/fapi/v1/algoOrder'?
   state.algos.find(o=>String(o.algoId)===String(p.algoId)):null;
  if(removing&&String(p.algoId)===target){
   targetDeletes++;
   if(remainActive){
    state.calls.push({method,path,p});
    throw Error('Unknown DELETE outcome; original Algo remains active');
   }
  }
  const index=state.calls.length,response=await original(url,options);
  if(removing){
   canceled.set(String(removing.algoId),{...removing,algoStatus:'CANCELED'});
   if(String(removing.algoId)===target){
    if(lag)ghosts.set(target,{row:{...removing},left:lag});
    if(loseAck)throw Error('Cancellation accepted but DELETE ACK lost');
   }
  }
  if(method==='GET'&&path==='/fapi/v1/openAlgoOrders'){
   const body=[...(await response.json())];
   for(const ghost of ghosts.values())if(ghost.left>0){
    ghost.left--;ghostReads++;
    if(!body.some(o=>String(o.algoId)===String(ghost.row.algoId)))body.push({...ghost.row});
   }
   state.calls[index].response=body;
   return {...response,json:async()=>body};
  }
  return response;
 };
 return {target,queries,deletes:()=>targetDeletes,ghostReads:()=>ghostReads};
}

test('Successful DELETE tolerates delayed openAlgo absence without repeating any cancellation',async t=>{
 const fx=await protectedLong(t),trace=settleSnapshots(fx);
 const cancel=settleCancellation(fx,{lag:3});
 await fx.s.signal(signal('SHORT'),true,quote);
 assertProtectedOpposite(fx,trace);
 assert.equal(cancel.deletes(),1);assert.equal(cancel.ghostReads(),3);
 const deletes=fx.state.calls.slice(fx.start).filter(c=>c.method==='DELETE');
 assert.equal(new Set(deletes.map(c=>String(c.p.algoId))).size,deletes.length);
});

test('Lost DELETE ACK can settle from the exact terminal Algo query and confirmed absence without a second DELETE',async t=>{
 const fx=await protectedLong(t),trace=settleSnapshots(fx);
 const cancel=settleCancellation(fx,{lag:2,loseAck:true});
 await fx.s.signal(signal('SHORT'),true,quote);
 assertProtectedOpposite(fx,trace);
 assert.equal(cancel.deletes(),1);assert.equal(cancel.ghostReads(),2);
 assert.equal(cancel.queries.length,1);
 assert.equal(cancel.queries[0].symbol,symbol);assert.equal(cancel.queries[0].algoId,cancel.target);
});

for(const [label,options] of [
 ['still active after unknown DELETE',{remainActive:true}],
 ['individual cancellation outcome unreadable',{loseAck:true,unknownQuery:true}],
 ['successful DELETE but active-list absence never confirms',{lag:Infinity}]
])test('Cancellation '+label+' halts with no second DELETE and no opposite entry',{timeout:5000},async t=>{
 const fx=await protectedLong(t);settleSnapshots(fx);
 const cancel=settleCancellation(fx,options);
 await fx.s.signal(signal('SHORT'),true,quote);
 const count=writes(fx.state.calls.slice(fx.start)).length;
 await fx.s.signal({...signal('SHORT'),id:'later-cancel-check',barTime:2700000},true,quote);
 const calls=fx.state.calls.slice(fx.start);
 assert.equal(fx.s.halted,true);assert.equal(cancel.deletes(),1);
 assert.equal(writes(calls).length,count,'HALT must not repeat a mutation on the next signal');
 assert.equal(closePosts(calls).length,1);assert.equal(newEntries(calls).length,0);
 assert.equal(calls.filter(c=>c.method==='DELETE').length,1);
 assert.equal(fx.state.qty,0);
 assert.equal(fx.state.algos.length,options.remainActive?4:3);
 const saved=intent(fx.s);
 if(options.lag===Infinity){
  assert.equal(saved.phase,'REVERSE_CLOSE_FILLED');
  assert.equal(saved.removingAlgoId,null);
  assert.ok(saved.cancelledAlgoIds.includes(cancel.target),
   'An accepted cancellation is durably remembered even while the active list lags');
 }else{
  assert.equal(saved.phase,'REVERSE_ALGO_CLEARING');
  assert.equal(saved.removingAlgoId,cancel.target);
 }
 assert.equal(saved.oldEntryId,fx.oldEntryId);
 assert.equal(saved.closeId,closePosts(calls)[0].p.newClientOrderId);
 assert.ok(saved.closeOrderId);
});
