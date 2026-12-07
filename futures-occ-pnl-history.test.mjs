import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {LiveStatsLedger} from './binance-live-stats.mjs';
import {createOCCPnlHistoryPoll,syncOCCPnlHistory} from './futures-live-history.mjs';

const DAY=86400000,now=Date.UTC(2026,11,7),symbol='NEARUSDT',root='OCCM-0123456789abcd';
const order=(orderId,side,qty,at,extra={})=>({symbol,orderId,clientOrderId:root,type:'LIMIT',
 status:'FILLED',positionSide:'BOTH',side,executedQty:String(qty),reduceOnly:false,time:at,...extra});
const fill=(id,o,at,pnl,fee)=>({id,symbol,orderId:o.orderId,side:o.side,qty:o.executedQty,price:'20',
 time:at,realizedPnl:String(pnl),commission:String(fee),commissionAsset:'USDT'});
function records(){
 const entry=order(1,'BUY',2,now-83*DAY),partial=order(3,'BUY',1,now-5000,
  {clientOrderId:'OCCM-2123456789abcd',status:'PARTIALLY_FILLED'});
 const exit=order(2,'SELL',2,now-75*DAY,{clientOrderId:'binance-child',type:'MARKET',reduceOnly:true});
 const manual=order(4,'SELL',2,now-5000,{clientOrderId:'manual'});
 const algo={symbol,algoId:110,clientAlgoId:root+'-TP1',positionSide:'BOTH',side:'SELL',
  algoStatus:'FINISHED',actualOrderId:2,orderType:'TAKE_PROFIT_MARKET',time:entry.time+1};
 return {orders:[entry,exit,partial,manual],algos:[algo],fills:[
  fill(11,entry,entry.time,0,.04),fill(12,exit,exit.time,4,.05),
  fill(13,partial,partial.time,0,.01),fill(14,manual,manual.time,-900,.04)]};
}
function mock(source,hook=()=>null){
 const calls=[];
 return {calls,async get(path,p){
  calls.push({path,p});assert.equal(p.symbol,symbol);
  const override=hook(path,p);if(override!==null)return override;
  if(path==='/fapi/v1/order')return source.orders.find(o=>String(o.orderId)===String(p.orderId));
  const rows=new Map([['/fapi/v1/allOrders',source.orders],['/fapi/v1/allAlgoOrders',source.algos],
   ['/fapi/v1/userTrades',source.fills]]).get(path);
  assert.ok(rows,'Background P&L should not request '+path);
  assert.ok(p.endTime-p.startTime<7*DAY&&p.endTime>=p.startTime);
  return rows.filter(r=>r.time>=p.startTime&&r.time<=p.endTime);
 }};
}
function database(t){
 const dir=mkdtempSync(join(tmpdir(),'occ-pnl-backfill-')),path=join(dir,'test.sqlite');
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return ()=>new LiveStatsLedger(path,{symbol});
}
test('Time-bounded symbol history catches older OCC children and live partial fills across restarts and excludes manual orders',async t=>{
 const open=database(t),api=mock(records());
 for(let pass=0;pass<18;pass++){
  const ledger=open();
  try{await syncOCCPnlHistory(api,ledger,{now});}finally{ledger.close();}
 }
 const ledger=open();
 try{
  const report=ledger.report();
  assert.equal(ledger.orders().some(o=>o.order_id==='4'),false);
  assert.deepEqual(ledger.orders().map(o=>o.order_id).sort(),['1','2','3']);
  assert.equal(report.summary.closed,1);
  assert.ok(Math.abs(report.positions[0].netExFundingUSDT-3.91)<1e-8);
  assert.equal(ledger.historyMeta('occ_pnl_recent_end'),now);
  assert.equal(ledger.historyMeta('occ_pnl_history_completed_at'),now);
  const before=api.calls.length;
  await syncOCCPnlHistory(api,ledger,{now:now+10000});
  assert.ok(api.calls.slice(before).every(c=>!c.p.startTime||c.p.startTime>=now-600000));
 }finally{ledger.close();}
});
test('Backfill retries failed pages and progressively splits dense history without claiming the unavailable slice',async t=>{
 const open=database(t),ledger=open(),oldest=now-90*DAY+1;
 const api=mock(records(),(path,p)=>{
  if(path==='/fapi/v1/userTrades'&&p.startTime<now-80*DAY&&p.endTime-p.startTime>DAY/8)
   return Array(1000).fill({});
  return null;
 });
 try{
  await assert.rejects(syncOCCPnlHistory(api,ledger,{now}),/capacity/);
  assert.equal(ledger.historyMeta('occ_pnl_history_end'),null);
  assert.equal(ledger.historyMeta('occ_pnl_history_span'),3*DAY);
  for(let i=0;i<10&&!ledger.historyMeta('occ_pnl_history_end');i++){
   try{await syncOCCPnlHistory(api,ledger,{now});}catch(e){assert.match(e.message,/capacity/);}
  }
  assert.ok(ledger.historyMeta('occ_pnl_history_end')>=oldest);
  assert.equal(ledger.historyMeta('occ_pnl_history_completed_at'),null);
 }finally{ledger.close();}
});
test('Inconsistent exchange fill window cannot advance a recent cursor',async t=>{
 const ledger=database(t)(),source=records(),api=mock(source,(path)=>path==='/fapi/v1/userTrades'?[source.fills[0]]:null);
 try{
  await assert.rejects(syncOCCPnlHistory(api,ledger,{now,recentOnly:true}),/timestamps/);
  assert.equal(ledger.historyMeta('occ_pnl_recent_end'),null);
 }finally{ledger.close();}
});
test('Lightweight background scan rotates without depending on selected tabs or holding the order executor',async()=>{
 const calls=[];let release;
 const archived={archived:true,refreshOCCPnlHistory:async()=>{calls.push('archived');return {skipped:true};}};
 const one={api:{},refreshOCCPnlHistory:async()=>{calls.push('one');await new Promise(resolve=>{release=resolve;});}};
 const two={api:{},refreshOCCPnlHistory:async()=>{calls.push('two');}};
 const map=new Map([['gone',archived],['off',{api:null}],['one',one],['two',two]]);
 const poll=createOCCPnlHistoryPoll({pnlHistorySessions:()=>map});
 const pending=poll();await new Promise(r=>setImmediate(r));
 assert.deepEqual(calls,['archived','one']);await poll();
 release();await pending;await poll();
 assert.deepEqual(calls,['archived','one','two']);
});
