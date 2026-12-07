import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrowserFutures} from './futures-browser-service.mjs';
import {UnifiedPortfolio} from './unified-portfolio.mjs';
import {LiveStatsLedger,readAllTimeOCCPnl} from './binance-live-stats.mjs';

const symbol='NEARUSDT',group='OCCM-0123456789abcd';
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'occ-pnl-retired-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const btc=new BrowserFutures({dataDir:dir});btc.api={key:'local-test-key',secret:'local-test-secret'};
 const path=join(dir,'binance-'+symbol+'-live-stats.sqlite');
 const ledger=new LiveStatsLedger(path,{symbol});
 try{ledger.register({orderId:'101',groupId:group,clientId:group,side:'BUY',role:'ENTRY'});}
 finally{ledger.close();}
 const portfolio=new UnifiedPortfolio({dataDir:dir,btc});
 return {dir,path,btc,portfolio};
}
test('Previously removed symbol recovers actual registered fills via bounded history reads without a trading session',async t=>{
 const {dir,btc,portfolio}=fixture(t),calls=[],at=Date.now()-120000;
 let transports=0,closed=0;
 btc.transportFactory=options=>{
  transports++;
  assert.deepEqual(options.allowedSymbols,[symbol]);assert.equal(options.apiKey,btc.api.key);
  return {async get(path,p){
   calls.push(path);assert.equal(p.symbol,symbol);
   if(path==='/fapi/v1/userTrades')return (p.orderId?String(p.orderId)==='101':at>=p.startTime&&at<=p.endTime)?[{
    symbol,id:201,orderId:101,side:'BUY',qty:'20',price:'5',realizedPnl:'0',commission:'.05',commissionAsset:'USDT',time:at
   }]:[];
   if(path==='/fapi/v1/allAlgoOrders'||path==='/fapi/v1/allOrders')return [];
   throw Error('Unexpected signed read '+path);
  },close(){closed++;}};
 };
 const sessions=portfolio.pnlHistorySessions();
 const archived=sessions.get(symbol);
 assert.equal(archived.archived,true);assert.equal(archived.api,undefined);assert.equal(portfolio.get(symbol),null);
 assert.equal(transports,0);
 await archived.refreshOCCPnlHistory();
 assert.equal(transports,1);assert.equal(closed,1);
 assert.ok(calls.includes('/fapi/v1/userTrades'));
 assert.equal(readAllTimeOCCPnl(dir).netUSDT,-.05);
 assert.equal(portfolio.get(symbol),null);
 btc.api=null;
 assert.ok(!portfolio.pnlHistorySessions().has(symbol));
 assert.equal(await archived.refreshOCCPnlHistory(),null);
 assert.equal(transports,1);
});

test('Removing a symbol reconciles its recent fills before verifying FLAT again and closing its transport',async t=>{
 const {portfolio}=fixture(t),s=portfolio.createPeer(symbol),events=[];
 portfolio.rows.push({symbol,selected:false});
 s.api={close(){events.push('close');}};
 s.inspect=async()=>{events.push('inspect');return {positionBTC:0,openOrders:0,openAlgos:0};};
 s.refreshOCCPnlHistory=async options=>{assert.deepEqual(options,{recentOnly:true});events.push('recent');};
 await portfolio.remove(symbol);
 assert.deepEqual(events,['inspect','recent','inspect','close']);
 assert.equal(portfolio.get(symbol),null);
 assert.equal(portfolio.pnlHistorySessions().get(symbol).archived,true);
});

test('Re-adding a completely backfilled symbol invalidates retirement even if the final exchange sync fails',async t=>{
 const {path,btc,portfolio}=fixture(t),ledger=new LiveStatsLedger(path,{symbol});
 try{ledger.markOCCPnlWindow('occ_pnl_archived_at',Date.now()-60000);}finally{ledger.close();}
 btc.transportFactory=()=>{throw Error('A completed archive should not open a transport');};
 assert.equal((await portfolio.pnlHistorySessions().get(symbol).refreshOCCPnlHistory()).archiveComplete,true);
 assert.equal(portfolio.pnlHistorySessions().has(symbol),false,'Completed archives stop consuming polling slots');
 portfolio.verifyContract=async()=>{};
 const source=btc.api;btc.api=null;await portfolio.add(symbol);btc.api=source;
 const peer=portfolio.get(symbol);
 peer.api={close(){}};
 peer.inspect=async()=>({positionBTC:0,openOrders:0,openAlgos:0});
 peer.refreshOCCPnlHistory=async()=>{throw Error('Simulated history timeout');};
 await portfolio.remove(symbol);
 const calls=[];
 btc.transportFactory=()=>({async get(path){calls.push(path);return [];},close(){}});
 await portfolio.pnlHistorySessions().get(symbol).refreshOCCPnlHistory();
 assert.ok(calls.includes('/fapi/v1/userTrades'));
});
