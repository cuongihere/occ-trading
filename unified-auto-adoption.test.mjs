import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserFutures} from './futures-browser-service.mjs';
import {UnifiedPortfolio} from './unified-portfolio.mjs';
import {setup} from './test-support/xau-exchange.mjs';

async function running(t){
 const {s,api,state}=await setup(t);
 s.disarm();
 const btc=new BrowserFutures({dataDir:s.dir,credentialVault:s.vault});btc.api=api;
 const portfolio=new UnifiedPortfolio({dataDir:s.dir,btc});
 portfolio.rows=[{symbol:s.symbol,selected:true}];portfolio.peers.set(s.symbol,s);
 const original=api.get.bind(api);
 api.get=async(path,p)=>{
  if(path==='/fapi/v1/userTrades')return [];
  return original(path,p);
 };
 const enable=()=>portfolio.enable(s.symbol,'CHAP NHAN '+s.symbol+' FUTURES');
 return {s,api,state,portfolio,enable};
}
test('one explicit dashboard enable adopts an external position during M15 warmup and never sends another entry',async t=>{
 const {s,state,portfolio,enable}=await running(t);
 state.qty=.273;
 const at=state.calls.length;
 const result=await enable(),row=result.rows.find(r=>r.symbol===s.symbol);
 assert.equal(row.armed,true,row.autoWaitReason);assert.equal(row.autoRequested,false);
 assert.equal(row.market.ready,false);assert.equal(s.activeProtection.entry.qty,.273);
 assert.equal(s.activeProtection.entry.entryPrice,state.entryPrice);
 assert.equal(s.activeProtection.tps.length,3);assert.ok(s.activeProtection.stop.id);
 await enable();await portfolio.pollLimits();
 const writes=state.calls.slice(at).filter(c=>['POST','DELETE'].includes(c.method));
 assert.equal(writes.length,4);
 assert.ok(writes.every(c=>c.method==='POST'&&c.path==='/fapi/v1/algoOrder'&&c.p.symbol===s.symbol));
 assert.equal(state.qty,.273);
});
test('operator OFF cancels a queued request and an unavailable Binance read cannot arm or trade',async t=>{
 const {s,state,portfolio,enable}=await running(t);
 const inspect=s.inspect.bind(s);let snapshots=0;
 s.inspect=async()=>{snapshots++;throw Error('Binance unavailable');};
 const expected=state.calls.length;await enable();assert.equal(s.armed,false);
 assert.match(s.autoEnableRequest.reason,/Binance unavailable/);
 await portfolio.disable(s.symbol);s.inspect=inspect;
 await portfolio.pollLimits();
 assert.equal(snapshots,1);assert.equal(s.armed,false);assert.equal(s.autoEnableRequest,null);
 assert.ok(state.calls.slice(expected).every(c=>c.method==='GET'));
});
test('confirmed AUTO automatically completes adoption after an initial signed account outage',async t=>{
 const {s,state,portfolio,enable}=await running(t);
 state.qty=-.273;
 const inspect=s.inspect.bind(s);let unavailable=true;
 s.inspect=async()=>{if(unavailable)throw Error('timeout');return inspect();};
 await enable();assert.equal(s.armed,false);assert.equal(state.algos.length,0);
 unavailable=false;s.autoEnableRequest.retryAt=0;
 await portfolio.pollLimits();
 assert.equal(s.armed,true,s.autoEnableRequest?.reason);assert.equal(s.autoEnableRequest,null);
 assert.equal(s.activeProtection.entry.side,'SHORT');assert.equal(state.algos.length,4);
});
test('restarting with the original OCC LIMIT keeps its order ID, enables on a single click and protects its later fill',async t=>{
 const {s,api,state,fill}=await setup(t);
 await s.signal({id:'restart-pending',symbol:s.symbol,side:'LONG',barTime:900000,
  candleClose:3656.55,crossPrice:3654.72,triggerPrice:3654.72},true);
 const originalId=s.pendingLimit.orderId;const before=state.calls.length;
 const peer=new BrowserFutures({dataDir:s.dir,symbol:s.symbol,transportFactory:()=>api,credentialVault:s.vault});
 await peer.connect({apiKey:api.key,apiSecret:api.secret,environment:'production',remember:null});
 const btc=new BrowserFutures({dataDir:s.dir,credentialVault:s.vault});btc.api=api;
 const portfolio=new UnifiedPortfolio({dataDir:s.dir,btc});portfolio.rows=[{symbol:s.symbol,selected:true}];
 portfolio.peers.set(s.symbol,peer);
 await portfolio.pollLimits();assert.equal(state.entry.status,'NEW');
 await portfolio.enable(s.symbol,'CHAP NHAN '+s.symbol+' FUTURES');
 assert.equal(peer.armed,true,peer.autoEnableRequest?.reason);assert.equal(peer.pendingLimit.orderId,originalId);
 fill();await portfolio.pollLimits();
 assert.equal(peer.activeProtection?.entry.orderId,String(originalId),peer.error);assert.equal(state.algos.length,4);
 assert.ok(state.calls.slice(before).filter(c=>c.method==='POST'||c.method==='DELETE').every(c=>c.path==='/fapi/v1/algoOrder'));
});
