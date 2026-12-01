import test from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './test-support/xau-exchange.mjs';

const signal={id:'xau-limit-realistic',symbol:'XAUUSDT',side:'LONG',barTime:900000,
 candleClose:3656.55,crossPrice:3654.72,triggerPrice:3654.72};
function assertProtected(s,state){
 assert.equal(state.qty,.273,'The one known XAU LIMIT fill remains open with protection');
 assert.equal(s.pendingLimit,null,'A verified full fill must leave pending state');
 assert.equal(s.activeProtection?.entry.symbol,'XAUUSDT',s.error||'Missing protected entry');
 assert.equal(s.activeProtection.entry.qty,.273);
 assert.equal(s.activeProtection.entry.entryPrice,3654.72);
 const posts=state.calls.filter(c=>c.method==='POST');
 assert.deepEqual(posts.map(c=>c.path),['/fapi/v1/order','/fapi/v1/algoOrder',
  '/fapi/v1/algoOrder','/fapi/v1/algoOrder','/fapi/v1/algoOrder']);
 assert.ok(posts.every(c=>c.p.symbol==='XAUUSDT'));
 assert.equal(posts[0].p.type,'LIMIT');assert.equal(posts[0].p.quantity,'0.273');
 assert.equal(posts[0].p.price,'3654.72');
 assert.equal(posts[1].p.type,'STOP_MARKET');assert.equal(posts[1].p.closePosition,'true');
 assert.ok(posts.slice(2).every(c=>c.p.type==='TAKE_PROFIT_MARKET'&&c.p.reduceOnly==='true'));
 assert.deepEqual(posts.slice(2).map(c=>Number(c.p.quantity)),[.09,.09,.093]);
}
test('XAU 0.273 full GTD fill verifies actual decimal responses and submits STOP before 3 TP',async t=>{
 const {s,state,fill}=await setup(t);
 await s.signal(signal,true);fill();await s.pollLimit();
 assertProtected(s,state);
});
test('XAU ACK then query timeout can reconcile a later full fill while entry submission is halted',async t=>{
 const {s,state,fill}=await setup(t,{failFirstOrderRead:true,holdOrderReadsAfterAck:true});
 await s.signal(signal,true);
 assert.ok(s.pendingLimit,'Known ACK must retain order identity after a read failure');
 state.blockOrderReads=false;state.orderReadFailures=0;fill();await s.pollLimit();
 assertProtected(s,state);
});
for(const lag of [{riskLag:2},{openOrderLag:1}])test(
 'XAU FILLED with transient snapshot lag '+JSON.stringify(lag)+' reconciles without another entry',async t=>{
 const {s,state}=await setup(t,{fillImmediately:true,...lag});
 await s.signal(signal,true);
 state.riskLag=0;state.openOrderLag=0;
 await s.pollLimit();
 assertProtected(s,state);
});
test('HALTED XAU entry still NEW is cancelled by its known order identity, without MARKET fallback',async t=>{
 const {s,state}=await setup(t,{failFirstOrderRead:true,holdOrderReadsAfterAck:true});
 await s.signal(signal,true);
 assert.ok(s.pendingLimit);state.blockOrderReads=false;state.orderReadFailures=0;await s.pollLimit();
 assert.equal(state.entry.status,'CANCELED');
 assert.equal(s.pendingLimit,null);
 assert.equal(state.qty,0);assert.equal(state.algos.length,0);
 const posts=state.calls.filter(c=>c.method==='POST');
 assert.equal(posts.length,1);assert.equal(posts[0].p.type,'LIMIT');
 assert.equal(state.calls.filter(c=>c.method==='DELETE'&&c.path==='/fapi/v1/order').length,1);
});
