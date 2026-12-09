import test from 'node:test';
import assert from 'node:assert/strict';
import {settleAdoptionTarget} from './futures-adopt-market.mjs';
import {protectionRequests} from './futures-protection-plan.mjs';

function fixture(role,side='LONG'){
 const symbol='BTCUSDT',clientPrefix='OCCBTC-aaaabbbbccccdd';
 const entry={symbol,side,adoption:{},entryPrice:100,qty:0.09,clientPrefix,orderId:'ADOPT-'+clientPrefix};
 const plan=protectionRequests({symbol,side,entryPrice:100,filledQty:0.09,stepSize:0.001,tickSize:0.1,clientPrefix},{});
 const request=role==='SL'?plan.stop:plan.tps[Number(role[2])-1];
 let state,postCount=0,checks=0;
 const h={now:100000,price:Number(request.triggerPrice),readable:true,status:'FILLED',fillQty:null,match:true};
 const api={key:'test',exchangeNow:()=>h.now,async get(path,p){
  if(path.endsWith('/ticker/price'))return {symbol,price:h.price,time:100000};
  if(path.endsWith('/userTrades'))return [{id:44,orderId:p.orderId,symbol,positionSide:'BOTH',side:h.order.side,qty:h.order.executedQty}];
  assert.equal(p.origClientOrderId,state.clientId);if(!h.readable)throw Error('unavailable');
  if(!h.order)throw Error('Binance GET /fapi/v1/order HTTP 400 (code -2013)');return h.order;
 },async post(_,p){
  assert.equal(p.newClientOrderId,state.clientId);postCount++;
  if(h.reject)throw Error('Binance POST /fapi/v1/order HTTP 400 (code -2022)');
  h.order={symbol,orderId:28,clientOrderId:p.newClientOrderId,positionSide:'BOTH',side:p.side,type:'MARKET',
   reduceOnly:true,closePosition:false,origQty:p.quantity,executedQty:h.fillQty??p.quantity,status:h.status,avgPrice:'100'};
  if(h.lost)throw Error('timeout');return h.order;
 }};
 const s={api,symbol,environment:'production',busy:true,filters:{stepSize:.001,minQty:.001,maxQty:2}};
 const verifyPosition=async()=>{checks++;return {symbol,entryPrice:100,dualSidePosition:false,positionSourcesAgree:true,
  positionBTC:(side==='LONG'?1:-1)*(h.match?.09:.1),accountPositionBTC:(side==='LONG'?1:-1)*(h.match?.09:.1)};};
 const run=()=>settleAdoptionTarget(s,{entry,role,request,state,save:x=>state=structuredClone(x),verifyPosition});
 return {h,run,request,posts:()=>postCount,checks:()=>checks,state:()=>state};
}
for(const role of ['SL','TP1','TP2','TP3'])for(const side of ['LONG','SHORT'])
 test('immediately executable '+side+' '+role+' closes only its planned share and verifies signed trades',async()=>{
  const f=fixture(role,side);const r=await f.run(),qty=role==='TP1'||role==='TP2'?Number(f.request.quantity):0.09;
  assert.equal(r.qty,qty);assert.equal(r.side,side==='LONG'?'SELL':'BUY');assert.equal(r.role,role);
  assert.equal(f.posts(),1);assert.equal(f.checks(),2);
  f.h.match=false;assert.deepEqual(await f.run(),r);assert.equal(f.posts(),1);assert.equal(f.checks(),2);
 });
test('receded price, stale quote or changed position cannot create MARKET',async()=>{
 const f=fixture('TP3');f.h.price=100;assert.equal(await f.run(),null);
 f.h.now+=10000;await assert.rejects(f.run(),/quá hạn/);f.h.now=100000;f.h.match=false;
 await assert.rejects(f.run(),/đã đổi/);assert.equal(f.posts(),0);
});
test('lost ACK and working partial MARKET are read back by exact ID, terminal partial can rebase only actual receipt',async()=>{
 const f=fixture('SL');Object.assign(f.h,{lost:true,readable:false,fillQty:'0.01',status:'PARTIALLY_FILLED'});
 await assert.rejects(f.run(),/unavailable/);assert.ok(f.state()?.clientId);assert.equal(f.posts(),1);
 Object.assign(f.h,{readable:true,match:false});await assert.rejects(f.run(),/đợi khớp/);assert.equal(f.posts(),1);
 f.h.order.status='EXPIRED';assert.equal((await f.run()).qty,.01);assert.equal(f.posts(),1);
});
test('only an explicit rejection and signed not-found clears an unfilled submission',async()=>{
 const f=fixture('SL');f.h.reject=true;f.h.readable=false;
 await assert.rejects(f.run(),/unavailable/);assert.equal(f.state().rejected,true);
 f.h.readable=true;await assert.rejects(f.run(),/đã từ chối/);assert.equal(f.state(),null);assert.equal(f.posts(),1);
});
