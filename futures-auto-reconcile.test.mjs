import test from 'node:test';
import assert from 'node:assert/strict';
import {steppedTrade} from './test-support/step-stop-exchange.mjs';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';
import {setup} from './test-support/xau-exchange.mjs';

async function scenario(t,options={}){
 const fixture=await steppedTrade(t,options),{state,s,api,archive}=fixture;
 const trades=[],registered=new Set();
 const trade=(orderId,side,qty)=>trades.push({id:String(100+trades.length),orderId:String(orderId),
  symbol:s.symbol,positionSide:'BOTH',side,qty:String(qty)});
 function addFills(){
  for(const order of state.orders.values())if(order.status==='FILLED'&&!registered.has(String(order.orderId))){
   trade(order.orderId,order.side,order.executedQty);registered.add(String(order.orderId));
  }
 }
 addFills();
 const get=api.get.bind(api);
 api.get=async(path,p={})=>{
  if(path==='/fapi/v1/userTrades'){
   addFills();
   return structuredClone(trades.filter(r=>p.orderId?r.orderId===String(p.orderId):BigInt(r.id)>=BigInt(p.fromId||0)));
  }
  return get(path,p);
 };
 const disk=new ProtectionCheckpoint(s.protectionPath);
 function remove(role){
  const row=fixture.findLeg(role);assert.ok(row);
  state.algos=state.algos.filter(x=>x!==row);archive.set(String(row.algoId),{...row,algoStatus:'CANCELED'});
  return row;
 }
 const count=()=>state.calls.filter(x=>x.method==='POST').length;
 return {...fixture,disk,trades,addFills,trade,remove,count};
}
test('audit repairs only the missing TP after an earlier TP fill, keeps SL and AUTO, and is idempotent',async t=>{
 const {s,state,fillLeg,remove,count,disk}=await scenario(t);
 fillLeg('TP1');const old=remove('TP3'),original=disk.load();
 const before=count();assert.equal((await s.autoReconcile()).status,'protected',s.error);
 const cp=disk.load(),newTp=cp.tps.find(x=>x.role==='TP3');
 assert.notEqual(newTp.id,String(old.algoId));
 assert.match(newTp.clientId,/-R[0-9a-f]{6}-TP3$/);
 assert.equal(cp.stop.id,original.stop.id);assert.equal(count(),before+1);
 assert.equal(s.halted,false);assert.equal(s.armed,true);
 assert.equal(state.algos.find(x=>String(x.algoId)===newTp.id).quantity,old.quantity);
 await s.autoReconcile();assert.equal(count(),before+1);
});
test('missing SL is restored without replacing live TPs or closing a verified trade',async t=>{
 const {s,remove,count,state,disk}=await scenario(t,{side:'SHORT'});
 const original=disk.load();remove('SL');const before=count();
 assert.equal((await s.autoReconcile()).status,'protected',s.error);
 const cp=disk.load();assert.equal(cp.stop.triggerPrice,original.stop.triggerPrice);
 assert.notEqual(cp.stop.clientId,original.stop.clientId);assert.deepEqual(cp.tps,original.tps);
 assert.equal(count(),before+1);assert.ok(state.qty<0);
});
test('a manual close plus equal size re-entry cannot be adopted or given new exits',async t=>{
 const {s,remove,count,trade,state}=await scenario(t);remove('SL');
 trade(8888,'SELL',state.qty);trade(8889,'BUY',state.qty);
 const before=count();await assert.rejects(s.autoReconcile(),/ngoài OCC|giao dịch khác/);
 assert.equal(count(),before);assert.equal(s.halted,true);
});
test('resolves a lost TP acknowledgement without repeating its POST; ambiguous absence keeps the intent',async t=>{
 const {s,state,disk,count,remove,archive}=await scenario(t),cp=disk.load(),old=cp.tps.pop(),before=count();
 cp.phase='HALTED';cp.halted=true;cp.inFlight={role:'TP3',clientAlgoId:old.clientId};
 disk.save(cp);s.saveIntent({phase:'LIMIT_FILLED',clientId:cp.entry.clientPrefix,orderId:cp.entry.orderId,side:cp.entry.side});
 s.activeProtection=null;s.previousProtection=cp;s.halted=true;s.armed=false;
 assert.equal((await s.autoReconcile()).status,'protected');assert.equal(count(),before);
 assert.equal(s.armed,false);
 remove('TP3');archive.delete(String(old.id));disk.save(cp);s.halted=true;s.previousProtection=cp;s.activeProtection=null;
 await assert.rejects(s.autoReconcile());assert.ok(disk.load().inFlight);assert.equal(count(),before);
 assert.equal(state.algos.length,3);
});
test('an interrupted construction with an unsubmitted TP3 restores that leg using the saved client prefix',async t=>{
 const {s,state,count,disk}=await scenario(t),cp=disk.load(),old=cp.tps.pop();
 state.algos=state.algos.filter(x=>String(x.algoId)!==old.id);
 cp.phase='HALTED';cp.halted=true;cp.inFlight=null;disk.save(cp);s.halted=true;s.activeProtection=null;s.previousProtection=cp;
 s.saveIntent({phase:'LIMIT_FILLED',clientId:cp.entry.clientPrefix,orderId:cp.entry.orderId,side:cp.entry.side});
 const before=count();assert.equal((await s.autoReconcile()).status,'protected');assert.equal(count(),before+1);
 assert.equal(disk.load().tps.at(-1).clientId,old.clientId);
});
test('with all four exits absent and the contract past TP3, closes the verified full remaining size once',async t=>{
 const {s,state,disk,count}=await scenario(t),cp=disk.load(),entry=cp.entry;
 // The process was interrupted after the Entry ACK but before the first protective POST.
 state.algos=[];disk.save({phase:'IDLE',entry:null,stop:null,tps:[],halted:false,inFlight:null});
 s.saveIntent({phase:'LIMIT_FILLED',clientId:entry.clientPrefix,orderId:entry.orderId,side:entry.side});
 s.activeProtection=null;s.previousProtection=null;s.halted=true;state.marketPrice=cp.tps[2].triggerPrice+1;
 const before=count();assert.equal((await s.autoReconcile()).status,'clean');assert.equal(count(),before+1);
 assert.equal(state.qty,0);assert.equal(disk.load().phase,'IDLE');assert.equal(s.halted,false);
 assert.equal((await s.autoReconcile()).status,'clean');assert.equal(count(),before+1);
});
test('unknown partially built trade that went flat only cancels its own orphan exits and releases the gate',async t=>{
 const {s,state,disk}=await scenario(t),cp=disk.load();cp.tps.pop();state.algos.pop();state.qty=0;
 cp.phase='HALTED';cp.halted=true;disk.save(cp);s.halted=true;s.activeProtection=null;s.previousProtection=cp;
 s.saveIntent({phase:'LIMIT_FILLED',clientId:cp.entry.clientPrefix,orderId:cp.entry.orderId,side:cp.entry.side});
 assert.equal((await s.autoReconcile()).status,'clean');assert.equal(state.algos.length,0);
 assert.equal(disk.load().phase,'IDLE');assert.equal(s.halted,false);assert.equal(s.armed,true);
});
test('an idle account read outage does not lock an armed symbol',async t=>{
 const {s}=await setup(t);s.inspect=async()=>{throw Error('HTTP 502');};
 await assert.rejects(s.autoReconcile(),/502/);assert.equal(s.armed,true);assert.equal(s.halted,false);
});
test('a canceled exchange STOP already breached closes only its proven remaining position, then removes TPs',async t=>{
 const {s,state,disk,count,remove,fillLeg}=await scenario(t);
 fillLeg('TP1');const old=remove('SL');state.marketPrice=Number(old.triggerPrice)-1;
 const before=count(),qty=state.qty;
 assert.equal((await s.autoReconcile()).status,'clean');assert.equal(s.halted,false);assert.equal(state.qty,0);
 const post=state.calls.filter(x=>x.method==='POST').at(-1);
 assert.equal(post.p.reduceOnly,'true');assert.equal(Number(post.p.quantity),qty);
 assert.equal(count(),before+1);assert.equal(state.algos.length,0);assert.equal(disk.load().phase,'IDLE');
});
test('a terminal unfilled market order clears a stale gate only with signed identity and an empty account',async t=>{
 const {s,state}=await setup(t);
 const clientId='OCCM-abcdefabcdef12',orderId='456';
 const old={phase:'ENTRY_ACK',orderId,clientId,side:'LONG',qty:0.5};
 s.saveIntent(old);s.halted=true;
 state.orders.set(orderId,{symbol:s.symbol,orderId,clientOrderId:clientId,positionSide:'BOTH',type:'MARKET',
  side:'BUY',reduceOnly:false,closePosition:false,origQty:'0.5',executedQty:'0',status:'EXPIRED'});
 assert.equal((await s.autoReconcile()).status,'clean');assert.equal(s.armed,true);assert.equal(s.halted,false);
 s.saveIntent({...old,clientId:'OCCM-bbbbbbcccccc22'});s.halted=true;
 await assert.rejects(s.autoReconcile());assert.equal(s.halted,true);
});
test('a lost entry acknowledgement and an empty order response cannot be cleared as an explicit rejection',async t=>{
 const {s,api}=await setup(t);const intent={phase:'ENTRY_SENDING',clientId:'OCCM-abcdefabcdef12',side:'LONG',qty:0.5};
 s.saveIntent(intent);s.halted=true;const get=api.get.bind(api);
 api.get=async(path,p)=>path==='/fapi/v1/order'?null:get(path,p);
 await assert.rejects(s.autoReconcile());assert.equal(s.halted,true);
 api.get=async(path,p)=>{if(path==='/fapi/v1/order')throw Error('Binance GET /fapi/v1/order HTTP 400 (code -2013)');return get(path,p);};
 await assert.rejects(s.autoReconcile());assert.equal(s.halted,true);
 s.saveIntent({...intent,rejected:true,rejectedAt:api.exchangeNow()-16000});
 assert.equal((await s.autoReconcile()).status,'clean');
});

test('ticker outage still restores the canceled exchange STOP without sending a market order',async t=>{
 const {s,api,state,remove,count,disk}=await scenario(t);
 remove('SL');const get=api.get.bind(api);
 api.get=async(path,p)=>{if(path==='/fapi/v1/ticker/price')throw Error('HTTP 502');return get(path,p);};
 const before=count();assert.equal((await s.autoReconcile()).status,'protected');
 assert.equal(count(),before+1);assert.ok(state.qty>0);
 assert.equal(state.calls.filter(c=>c.method==='POST').at(-1).p.clientAlgoId,disk.load().stop.clientId);
});
test('foreign close and equal-size re-entry during the price read prevent a new Algo on the new position',async t=>{
 const {s,api,trade,state,remove,count}=await scenario(t);
 remove('SL');const get=api.get.bind(api);let changed=false;
 api.get=async(path,p)=>{
  if(path==='/fapi/v1/ticker/price'&&!changed){trade(77777,'SELL',state.qty);trade(88888,'BUY',state.qty);changed=true;}
  return get(path,p);
 };
 const before=count();await assert.rejects(s.autoReconcile(),/thay đổi|ngoài OCC/);
 assert.equal(count(),before);assert.equal(changed,true);
});

async function partialClose(t){
 const f=await scenario(t);
 const {s,state,disk,remove,trade}=f,cp=disk.load(),old=remove('TP3');
 const receipt={role:'TP3',reason:'MISSING',triggerPrice:Number(old.triggerPrice),orderId:'12345',
  clientId:'OCCM-abcdefaabbcc11',quantity:state.qty,executedQty:0.02};
 state.orders.set(receipt.orderId,{orderId:receipt.orderId,clientOrderId:receipt.clientId,symbol:s.symbol,positionSide:'BOTH',
  side:'SELL',type:'MARKET',reduceOnly:true,closePosition:false,origQty:String(receipt.quantity),
  executedQty:String(receipt.executedQty),status:'EXPIRED',avgPrice:String(receipt.triggerPrice)});
 trade(receipt.orderId,'SELL',receipt.executedQty);
 state.qty=Number((state.qty-receipt.executedQty).toFixed(8));
 s.saveIntent({phase:'PROTECTED',clientId:cp.entry.clientPrefix,orderId:cp.entry.orderId,protectivePartialFills:[receipt]});
 return {...f,receipt};
}
test('after restart a terminal partial final MARKET finishes only its signed residual after price reverses',async t=>{
 const {s,state,count,receipt,disk}=await partialClose(t);s.activeProtection=null;s.previousProtection=disk.load();s.halted=true;
 const before=count(),remaining=state.qty;assert.ok(state.marketPrice<receipt.triggerPrice);
 assert.equal((await s.autoReconcile()).status,'clean');assert.equal(count(),before+1);
 const sell=state.calls.filter(x=>x.method==='POST').at(-1);
 assert.equal(sell.p.reduceOnly,'true');assert.equal(Number(sell.p.quantity),remaining);
 assert.equal(state.qty,0);assert.equal(state.algos.length,0);assert.equal(disk.load().phase,'IDLE');
 await s.autoReconcile();assert.equal(count(),before+1);
});
test('further market close is withheld on a replacement position or a still-active partial order',async t=>{
 const {s,state,count,receipt,trade}=await partialClose(t);const before=count(),o=state.orders.get(receipt.orderId);
 o.status='PARTIALLY_FILLED';
 await assert.rejects(s.autoReconcile(),/chưa xác nhận/);assert.equal(count(),before);
 o.status='EXPIRED';trade(77777,'SELL',state.qty);trade(88888,'BUY',state.qty);
 await assert.rejects(s.autoReconcile(),/ngoài OCC/);assert.equal(count(),before);
});
