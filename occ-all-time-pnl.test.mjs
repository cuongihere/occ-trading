import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {LiveStatsLedger,readAllTimeOCCPnl} from './binance-live-stats.mjs';

const day=86400000,old=Date.UTC(2023,0,1),recent=old+720*day;
function folder(t){
 const dir=mkdtempSync(join(tmpdir(),'occ-all-time-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return dir;
}
function fill(symbol,id,orderId,side,qty,realizedPnl,commission,time,commissionAsset='USDT'){
 return {symbol,id,orderId,side,qty,price:100,realizedPnl,commission,time,commissionAsset};
}
function register(ledger,orderId,side,role){
 const groupId=ledger.symbol==='BTCUSDT'?'OCCBTC-0123456789abcd':'OCCM-0123456789abcd';
 ledger.register({orderId,groupId,clientId:role==='ENTRY'?groupId:groupId+'-'+role,side,role});
}

test('All-time OCC P&L sums actual fills across current and removed symbols, including partial exits and opening fees',t=>{
 const dir=folder(t),btcPath=join(dir,'binance-live-stats.sqlite');
 const btc=new LiveStatsLedger(btcPath);
 try{
  register(btc,100,'BUY','ENTRY');
  register(btc,101,'SELL','TP1');
  const entry=fill('BTCUSDT',1,100,'BUY',1,0,0.2,old);
  const partial=fill('BTCUSDT',2,101,'SELL',0.4,4,0.1,old+day);
  const laterMatched=fill('BTCUSDT',3,102,'SELL',0.1,-1,0.05,recent);
  const manual=fill('BTCUSDT',4,998,'SELL',2,999,0.09,recent);
  const opposite=fill('BTCUSDT',5,100,'SELL',0.5,100,0.1,old);
  btc.ingest([entry,partial,manual]);btc.ingest([partial]);
  const accountFills=[entry,partial,laterMatched,manual,opposite];
  btc.ingestExchange(accountFills);btc.ingestExchange(accountFills);
  register(btc,102,'SELL','TP2');
  btc.ingestIncome([{symbol:'BTCUSDT',incomeType:'FUNDING_FEE',tranId:'42',asset:'USDT',income:100,time:recent}]);
 }finally{btc.close();}
 const alt=new LiveStatsLedger(join(dir,'binance-NEARUSDT-live-stats.sqlite'),{symbol:'NEARUSDT'});
 try{
  register(alt,100,'SELL','ENTRY');register(alt,101,'BUY','SL');
  alt.ingest([fill('NEARUSDT',1,100,'SELL',2,0,0.1,old),fill('NEARUSDT',2,101,'BUY',2,-5,0.002,old+day,'BNB')]);
 }finally{alt.close();}
 writeFileSync(join(dir,'unified-symbols.json'),'{"symbols":[]}');
 copyFileSync(btcPath,join(dir,'binance-BTCUSDT-live-stats.sqlite'));
 copyFileSync(btcPath,join(dir,'binance-live-stats.sqlite.backup'));
 const expected={netUSDT:-2.45,grossRealizedUSDT:-2,usdtFees:0.45,fillCount:5,
  nonUSDTFeeFills:1,firstFillAt:old,lastFillAt:recent};
 assert.deepEqual(readAllTimeOCCPnl(dir),expected);
 assert.deepEqual(readAllTimeOCCPnl(dir),expected);
});

test('Legacy audit lacking account history still counts real OCC fills and distinguishes zero P&L from no fills',t=>{
 const dir=folder(t),path=join(dir,'binance-live-stats.sqlite');
 assert.equal(readAllTimeOCCPnl(join(dir,'missing')).netUSDT,null);
 const ledger=new LiveStatsLedger(path);
 try{
  register(ledger,10,'BUY','ENTRY');
  assert.equal(readAllTimeOCCPnl(dir).fillCount,0);assert.equal(readAllTimeOCCPnl(dir).netUSDT,null);
  ledger.ingest([fill('BTCUSDT',1,10,'BUY',1,0,0,old,'BNB')]);
 }finally{ledger.close();}
 const legacy=new DatabaseSync(path);
 try{legacy.exec('DROP TABLE exchange_fills; DROP TABLE history_meta;');}finally{legacy.close();}
 assert.deepEqual(readAllTimeOCCPnl(dir),{netUSDT:0,grossRealizedUSDT:0,usdtFees:0,fillCount:1,
  nonUSDTFeeFills:0,firstFillAt:old,lastFillAt:old});
 writeFileSync(join(dir,'binance-ETHUSDT-live-stats.sqlite'),'damaged');
 assert.throws(()=>readAllTimeOCCPnl(dir),/database/);
});

test('An archived candidate exit needs its own OCC entry and must reduce the correct side',t=>{
 const dir=folder(t),path=join(dir,'binance-live-stats.sqlite'),ledger=new LiveStatsLedger(path);
 try{
  register(ledger,31,'SELL','TP1');register(ledger,32,'BUY','TP2');
  ledger.ingest([fill('BTCUSDT',1,31,'SELL',1,3,0.1,old),fill('BTCUSDT',2,32,'BUY',1,42,0.2,old)]);
  assert.equal(readAllTimeOCCPnl(dir).netUSDT,null);
  register(ledger,30,'BUY','ENTRY');
  assert.equal(readAllTimeOCCPnl(dir).fillCount,1);assert.equal(readAllTimeOCCPnl(dir).netUSDT,2.9);
 }finally{ledger.close();}
});

test('Two sources disagreeing on a matched trade ID cannot publish a misleading total',t=>{
 const dir=folder(t),ledger=new LiveStatsLedger(join(dir,'binance-live-stats.sqlite'));
 try{
  register(ledger,40,'BUY','ENTRY');
  const orig=fill('BTCUSDT',1,40,'BUY',1,0,0.1,old);
  ledger.ingest([orig]);
  ledger.ingestExchange([{...orig,orderId:99,side:'SELL',realizedPnl:12}]);
  assert.throws(()=>readAllTimeOCCPnl(dir),/cùng một lần khớp/);
 }finally{ledger.close();}
});
