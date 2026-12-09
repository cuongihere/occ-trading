import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {adoptPendingEntries,adoptedEntrySummary,restoreAdoptedEntries,maintainAdoptedEntries} from './futures-adopt-pending.mjs';

const symbol='NEARUSDT';
const order=(id,overrides={})=>({symbol,positionSide:'BOTH',side:'BUY',type:'LIMIT',price:'4',origQty:'5',orderId:id,
 clientOrderId:'external-'+id,reduceOnly:false,closePosition:false,executedQty:'0',status:'NEW',...overrides});
const algo=(id,overrides={})=>({symbol,positionSide:'BOTH',side:'BUY',orderType:'STOP_MARKET',quantity:'6',triggerPrice:'5',
 algoId:id,clientAlgoId:'condition-'+id,reduceOnly:false,closePosition:false,algoStatus:'NEW',actualOrderId:'0',...overrides});

function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'occ-adopt-pending-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const orders=new Map(),algos=new Map(),trades=[],calls=[];let net=0,published=0;
 const open=()=>[...orders.values()].filter(o=>['NEW','PARTIALLY_FILLED'].includes(o.status));
 const openAlgo=()=>[...algos.values()].filter(o=>['NEW','TRIGGERING'].includes(o.algoStatus));
 const api={key:'fixture-key',async get(path,p){
  calls.push({path,p});assert.equal(p.symbol,symbol);
  if(path==='/fapi/v1/openOrders')return structuredClone(open());
  if(path==='/fapi/v1/openAlgoOrders')return structuredClone(openAlgo());
  if(path==='/fapi/v1/order')return structuredClone(orders.get(String(p.orderId)));
  if(path==='/fapi/v1/algoOrder')return structuredClone(algos.get(String(p.algoId)));
  if(path==='/fapi/v1/userTrades'){
   if(p.limit===1)return structuredClone(trades.slice(-1));
   return structuredClone(trades.filter(i=>BigInt(i.id)>=BigInt(p.fromId)).slice(0,p.limit));
  }
  throw Error('unexpected request '+path);
 }};
 const account=()=>({symbol,dualSidePosition:false,canTrade:true,positionSourcesAgree:true,positionBTC:published,
  accountPositionBTC:published,openOrders:open().length,openAlgos:openAlgo().length,entryPrice:published?4:0});
 const connect=()=>({dir,symbol,api,busy:true,connecting:false,armed:false,environment:'production',filters:{stepSize:.1},inspect:async()=>account(),log(){}});
 const fill=(o,qty,{apply=true}={})=>{
  const q=Number(o.executedQty)+qty;o.executedQty=String(q);o.status=q===Number(o.origQty)?'FILLED':'PARTIALLY_FILLED';
  trades.push({symbol,positionSide:'BOTH',id:String(trades.length+1),orderId:String(o.orderId),side:o.side,qty:String(qty)});
  net+=(o.side==='BUY'?1:-1)*qty;if(apply)published=net;
 };
 return {s:connect(),connect,orders,algos,trades,calls,fill,publish:()=>{published=net;}};
}
test('explicit AUTO enrolls several external entries but no reduce-only exits; OFF + restart manages partial fills exactly once',async t=>{
 const f=fixture(t),a=order('21'),b=order('22');f.orders.set('21',a);f.orders.set('22',b);
 f.orders.set('23',order('23',{side:'SELL',reduceOnly:true}));f.algos.set('24',algo('24',{side:'SELL',closePosition:true}));
 let state=await adoptPendingEntries(f.s,{});assert.equal(state.pending,true);assert.deepEqual(state.watch.map(o=>o.orderId),['21','22']);
 assert.equal(adoptedEntrySummary(f.s).length,2);
 const next=f.connect();restoreAdoptedEntries(next);let handled=[];
 const onPosition=async ({account,watch})=>{handled.push(account.positionBTC);assert.deepEqual(watch.map(o=>o.orderId),['21','22']);};
 f.fill(a,2);await maintainAdoptedEntries(next,{onPosition});assert.deepEqual(handled,[2]);assert.equal(next.armed,false);
 await maintainAdoptedEntries(next,{onPosition});assert.deepEqual(handled,[2]);
 f.fill(a,3);await maintainAdoptedEntries(next,{onPosition});assert.deepEqual(handled,[2,5]);assert.equal(adoptedEntrySummary(next).length,1);
 f.fill(b,5);state=await maintainAdoptedEntries(next,{onPosition});assert.deepEqual(handled,[2,5,10]);assert.equal(state.pending,false);
 const restarted=f.connect();restoreAdoptedEntries(restarted);assert.equal(restarted.adoptedEntries,null);
});
test('watcher retains FILLED identity while account lags and onPosition fails; no new order, native cancellation or duplicate handoff',async t=>{
 const f=fixture(t),o=order('40');f.orders.set('40',o);await adoptPendingEntries(f.s);
 f.fill(o,5,{apply:false});let actions=0;
 await assert.rejects(maintainAdoptedEntries(f.s,{onPosition:()=>actions++}),/chưa đồng bộ/);
 assert.ok(f.s.adoptedEntries);assert.equal(actions,0);
 f.publish();await assert.rejects(maintainAdoptedEntries(f.s,{onPosition:()=>{throw Error('signed SL read unavailable');}}),/unavailable/);
 const next=f.connect();restoreAdoptedEntries(next);await maintainAdoptedEntries(next,{onPosition:()=>actions++});
 assert.equal(actions,1);assert.equal(next.adoptedEntries,null);
});
test('Algo entry is bound to its actual child; when filled/closed offline, two-sided fill history clears without managing another trade',async t=>{
 const f=fixture(t),p=algo('70');f.algos.set('70',p);const a=await adoptPendingEntries(f.s);assert.equal(a.watch[0].algoId,'70');
 p.algoStatus='FINISHED';p.actualOrderId='80';const child=order('80',{type:'MARKET',origQty:'6'});f.orders.set('80',child);
 let cb=0;const onPosition=()=>cb++;
 let result=await maintainAdoptedEntries(f.s,{onPosition});assert.equal(result.watch.find(w=>w.orderId==='80').clientId,child.clientOrderId);
 const close=order('81',{type:'MARKET',side:'SELL',reduceOnly:true,origQty:'6'});f.fill(child,6);f.fill(close,6);
 result=await maintainAdoptedEntries(f.s,{onPosition});assert.equal(result.pending,false);assert.equal(cb,0);
});
test('external canceled/expired order clears, while native pending order is left to its own lifecycle',async t=>{
 const f=fixture(t);const o=order('32'),native=order('33');f.s.pendingLimit={orderId:'33',clientId:native.clientOrderId};
 f.orders.set('32',o);f.orders.set('33',native);
 const enrolled=await adoptPendingEntries(f.s);assert.equal(enrolled.watch.length,1);assert.equal(enrolled.watch[0].orderId,'32');
 o.status='CANCELED';const end=await maintainAdoptedEntries(f.s);assert.equal(end.pending,false);assert.equal(f.s.pendingLimit.orderId,'33');
});
test('key mismatch, replaced order identity and separate manual same-size reopen cannot trigger a handoff',async t=>{
 const f=fixture(t),o=order('41');f.orders.set('41',o);await adoptPendingEntries(f.s);
 const next=f.connect();restoreAdoptedEntries(next);next.api={...next.api,key:'another-key'};
 await assert.rejects(maintainAdoptedEntries(next),/tài khoản Binance khác/);
 o.clientOrderId='replaced';await assert.rejects(maintainAdoptedEntries(f.s),/danh tính/);o.clientOrderId='external-41';
 f.fill(o,5);const x=order('42',{side:'SELL'}),y=order('43');f.fill(x,5);f.fill(y,5);
 await assert.rejects(maintainAdoptedEntries(f.s,{onPosition:()=>assert.fail('foreign re-entry')}),/ngoài các lệnh/);
});

test('ordinary external LIMIT protects initial partial quantity and rebases protection to the actual final fill after restart',async t=>{
 const {steppedTrade}=await import('./test-support/step-stop-exchange.mjs');
 const {adoptExchangePosition}=await import('./futures-adopt-position.mjs');
 const {BrowserFutures}=await import('./futures-browser-service.mjs');
 const {unlinkSync}=await import('node:fs');
 const {s,state,api}=await steppedTrade(t);
 s.disarm();s.activeProtection=null;s.previousProtection=null;unlinkSync(s.intentPath);unlinkSync(s.protectionPath);
 state.qty=0;state.algos=[];
 const external=order('90001',{symbol:s.symbol,clientOrderId:'my-existing-entry',origQty:'0.300',price:String(state.marketPrice)});
 state.entry=external;state.orders.set(String(external.orderId),external);
 const trades=[],get=api.get.bind(api);
 api.get=async(path,p)=>{
  if(path!=='/fapi/v1/userTrades')return get(path,p);
  return p.fromId?trades.filter(t=>BigInt(t.id)>=BigInt(p.fromId)).slice(0,p.limit):trades.slice(-p.limit);
 };
 const fill=(quantity,filled)=>{
  state.qty=Number((state.qty+quantity).toFixed(3));state.entryPrice=state.marketPrice;
  external.executedQty=String(state.qty);external.status=filled?'FILLED':'PARTIALLY_FILLED';
  trades.push({symbol:s.symbol,positionSide:'BOTH',id:String(trades.length+101),orderId:String(external.orderId),
   side:'BUY',qty:String(quantity),time:Date.now()});
 };
 const watch=async(s,poll)=>{
  s.busy=true;
  try{return poll?await maintainAdoptedEntries(s,{onPosition:o=>adoptExchangePosition(s,o)}):await adoptPendingEntries(s);}
  finally{s.busy=false;}
 };
 const at=state.calls.length;await watch(s,false);fill(.12,false);await watch(s,true);
 assert.equal(s.activeProtection.entry.qty,.12);assert.equal(state.algos.length,4);
 const next=new BrowserFutures({dataDir:s.dir,symbol:s.symbol,transportFactory:()=>api,credentialVault:s.vault});
 await next.connect({apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',environment:'production'});
 fill(.18,true);await watch(next,true);
 assert.equal(next.activeProtection.entry.qty,.30);assert.equal(next.armed,false);
 assert.ok(Math.abs(next.activeProtection.tps.reduce((q,x)=>q+x.qty,0)-.30)<1e-8);
 assert.equal(next.adoptedEntries,null);assert.equal(state.algos.length,4);
 assert.ok(state.calls.slice(at).filter(c=>c.method==='POST'||c.method==='DELETE').every(c=>c.path==='/fapi/v1/algoOrder'));
});

test('restarting AUTO with a pending entry preserves an earned native stepped stop and cleans its exits when flat',async t=>{
 const {steppedTrade}=await import('./test-support/step-stop-exchange.mjs');
 const {BrowserFutures}=await import('./futures-browser-service.mjs');
 const {activateSymbol,maintainAdoptedOrders}=await import('./futures-symbol-auto.mjs');
 const fx=await steppedTrade(t),{s,state,api,fillLeg}=fx;
 fillLeg('TP1');await s.monitor();assert.equal(s.activeProtection.stop.step,1);
 const original=s.activeProtection.entry.orderId,stop=s.activeProtection.stop.id,ids=state.algos.map(a=>a.algoId);
 const external=order('90901',{symbol:s.symbol,clientOrderId:'unrelated-resting',origQty:'.4',price:String(state.marketPrice-30)});
 state.entry=external;state.orders.set(String(external.orderId),external);
 const get=api.get.bind(api);api.get=(path,p)=>path==='/fapi/v1/userTrades'?Promise.resolve([]):get(path,p);
 const next=new BrowserFutures({dataDir:s.dir,symbol:s.symbol,transportFactory:()=>api,credentialVault:s.vault});
 await next.connect({apiKey:'mock-xau-key',apiSecret:'mock-xau-secret',environment:'production'});
 const start=state.calls.length;
 await activateSymbol(next,{assertCurrent(){},marketReady:()=>true,quote:()=>state.marketPrice});await maintainAdoptedOrders(next);
 assert.equal(next.activeProtection.entry.orderId,original);assert.equal(next.activeProtection.stop.id,stop);
 assert.deepEqual(state.algos.map(a=>a.algoId),ids);assert.ok(next.adoptedEntries);
 assert.deepEqual(state.calls.slice(start).filter(c=>c.method==='POST'||c.method==='DELETE'),[]);
 fillLeg('SL1');await next.monitor();
 assert.equal(next.activeProtection,null,next.error);assert.equal(next.halted,false);
 assert.equal(state.algos.length,0);assert.equal(external.status,'NEW');assert.ok(next.adoptedEntries);
});

test('a fill during first enrollment remains tracked when Binance position snapshots still say flat',async t=>{
 const f=fixture(t),o=order('71');f.orders.set('71',o);
 const get=f.s.api.get;let lists=0;
 f.s.api.get=async(path,p)=>{
  if(path==='/fapi/v1/openOrders'&&++lists===2)f.fill(o,5,{apply:false});
  if(path==='/fapi/v1/userTrades'&&p.orderId)return f.trades.filter(t=>t.orderId===p.orderId);
  return get(path,p);
 };
 await assert.rejects(adoptPendingEntries(f.s,{account:await f.s.inspect()}),/chưa đồng bộ/);
 const next=f.connect();restoreAdoptedEntries(next);assert.ok(next.adoptedEntries);
 f.publish();let managed;
 const result=await maintainAdoptedEntries(next,{onPosition:({account})=>{managed=account.positionBTC;}});
 assert.equal(managed,5);assert.equal(result.pending,false);
});

test('Binance-retired legacy watcher clears only after its retention lifetime and fresh proof of an entirely flat symbol',async t=>{
 const f=fixture(t),p=order('85');f.orders.set('85',p);let now=1740000000000;
 f.s.api.exchangeNow=()=>now;await adoptPendingEntries(f.s);f.orders.clear();
 const oldGet=f.s.api.get;
 f.s.api.get=(path,params)=>{
  if(path==='/fapi/v1/order')throw Error('Binance GET /fapi/v1/order HTTP 400 (code -2013): Order does not exist');
  return oldGet(path,params);
 };
 await assert.rejects(maintainAdoptedEntries(f.s),/-2013/);
 now+=4*86400000;f.orders.set('86',order('86'));await assert.rejects(maintainAdoptedEntries(f.s),/-2013/);
 f.orders.clear();assert.equal((await maintainAdoptedEntries(f.s)).pending,false);assert.equal(f.s.adoptedEntries,null);
});
