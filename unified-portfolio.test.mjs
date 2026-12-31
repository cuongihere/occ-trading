import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrowserFutures} from './futures-browser-service.mjs';
import {UnifiedPortfolio,validSymbol} from './unified-portfolio.mjs';
import {FuturesTransport} from './futures-transport.mjs';

const vault=()=>({exists:()=>false,load:()=>null,save:()=>{},delete:()=>{}});
const market=symbol=>({symbol,contractType:'PERPETUAL',status:'TRADING',
 baseAsset:symbol.slice(0,-4),quoteAsset:'USDT',marginAsset:'USDT'});
function fixture(t,{now=Date.now()}={}){
 const dir=mkdtempSync(join(tmpdir(),'occ-unified-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const btc=new BrowserFutures({dataDir:dir,credentialVault:vault()});
 const calls=[];
 const publicGet=async(path,params={})=>{
  calls.push({path,params});
  if(path==='/fapi/v1/exchangeInfo')return {symbols:[
   market('BTCUSDT'),market('ETHUSDT'),market('SOLUSDT'),
   {...market('XAUUSDT'),contractType:'TRADIFI_PERPETUAL'},
   {...market('XAGUSDT'),contractType:'TRADIFI_PERPETUAL'},
   {...market('XRPUSDT'),contractType:'CURRENT_QUARTER'},
   {...market('BNBUSDT'),status:'BREAK'},
   {...market('LTCUSDT'),marginAsset:'USDC'}
  ]};
  if(path==='/fapi/v1/ticker/price')return {symbol:params.symbol,price:'2000'};
  throw Error('Unexpected market read '+path);
 };
 const p=new UnifiedPortfolio({dataDir:dir,btc,clock:()=>now,publicGet});
 return {p,btc,dir,calls};
}
test('Coin selection accepts only exact TRADING USDT Perpetual, with BTC always present',async t=>{
 const h=fixture(t);
 assert.equal(validSymbol('BTCUSDT'),true);
 assert.equal(validSymbol('ETHUSDT'),true);
 assert.equal(validSymbol('ETHBTC'),false);
 assert.equal(h.p.status().rows.length,1);
 assert.equal(h.p.status().rows[0].symbol,'BTCUSDT');
 for(const invalid of ['BTCUSDT','BAD','DOGE/USDT'])await assert.rejects(()=>h.p.add(invalid),/USDT/);
 for(const invalid of ['XRPUSDT','BNBUSDT','LTCUSDT'])await assert.rejects(()=>h.p.add(invalid),/Perpetual/);
 await h.p.add('ETHUSDT');
 assert.deepEqual(h.p.status().rows.map(x=>x.symbol),['BTCUSDT','ETHUSDT']);
 assert.equal(h.p.get('ETHUSDT').armed,false);
 assert.equal(h.p.get('ETHUSDT').vault.exists(),false);
 assert.equal(h.p.get('ETHUSDT').symbol,'ETHUSDT');
 assert.equal(h.p.get('ETHUSDT').squarePublisher,null);
});
test('Per-symbol settings, intent, SL/TP and audit DB never overwrite BTC settings',async t=>{
 const {p,btc,dir}=fixture(t);
 await p.add('ETHUSDT');await p.add('SOLUSDT');
 assert.equal(btc.path,join(dir,'futures-browser-settings.json'));
 assert.equal(btc.ledgerPath,join(dir,'binance-live-stats.sqlite'));
 assert.equal(p.get('ETHUSDT').ledgerPath,join(dir,'binance-ETHUSDT-live-stats.sqlite'));
 assert.notEqual(p.get('ETHUSDT').protectionPath,p.get('SOLUSDT').protectionPath);
 assert.notEqual(p.get('ETHUSDT').intentPath,p.get('SOLUSDT').intentPath);
 p.configure('ETHUSDT',{marginUSDT:55,leverage:7,slPercent:1.5,
  tp1Val:2,tp2Val:3,tp3Val:5,reverseOnSignal:true});
 p.configure('SOLUSDT',{marginUSDT:10,leverage:2});
 assert.equal(p.get('ETHUSDT').config.leverage,7);
 assert.equal(p.get('SOLUSDT').config.leverage,2);
 assert.equal(btc.config.leverage,5);
 assert.equal(p.get('ETHUSDT').config.reverseOnSignal,true);
 const saved=JSON.parse(readFileSync(join(dir,'futures-ETHUSDT-settings.json'),'utf8'));
 assert.equal(saved.tp3Val,5);
 assert.equal(existsSync(join(dir,'futures-browser-settings.json')),false);
});
test('A stepped-stop choice persists only for its symbol, including partial edits and legacy restart',async t=>{
 const {p,btc,dir}=fixture(t);
 await p.add('XAUUSDT');await p.add('SOLUSDT');
 const xau=p.get('XAUUSDT'),sol=p.get('SOLUSDT');
 p.configure('XAUUSDT',{stepStopEnabled:true});
 p.configure('XAUUSDT',{leverage:7});
 assert.equal(xau.config.stepStopEnabled,true);
 assert.equal(btc.config.stepStopEnabled,false);
 assert.equal(sol.config.stepStopEnabled,false);
 assert.throws(()=>p.configure('XAUUSDT',{tp2Val:1}),/TP1 < TP2 < TP3/);
 assert.equal(xau.config.tp2Val,2);
 btc.saveConfig({...btc.config,stepStopEnabled:true});
 btc.saveConfig({leverage:6});
 assert.equal(btc.config.stepStopEnabled,true);
 await p.add('ETHUSDT');
 assert.equal(p.get('ETHUSDT').config.stepStopEnabled,false);
 const legacy={...sol.config,tp1Val:3,tp2Val:1};
 delete legacy.stepStopEnabled;
 writeFileSync(sol.path,JSON.stringify(legacy));
 const reloaded=new UnifiedPortfolio({dataDir:dir,btc:new BrowserFutures({dataDir:dir,credentialVault:vault()}),publicGet:p.publicGet});
 for(const symbol of ['BTCUSDT','XAUUSDT','SOLUSDT']){
  assert.equal(reloaded.get(symbol).config.stepStopEnabled,symbol!=='SOLUSDT');
  assert.equal(reloaded.get(symbol).armed,false);
 }
 assert.equal(reloaded.get('SOLUSDT').config.tp2Val,1);
 reloaded.configure('XAUUSDT',{stepStopEnabled:false});
 assert.equal(reloaded.get('XAUUSDT').config.stepStopEnabled,false);
 assert.equal(reloaded.btc.config.stepStopEnabled,true);
});
test('Global AUTO selection persists but no Futures AUTO or exchange orders start on restart',async t=>{
 const {p,btc,dir}=fixture(t);
 await p.add('ETHUSDT');
 p.select('BTCUSDT',true);p.select('ETHUSDT',true);
 assert.equal(p.status().armedCount,0);
 const reloaded=new UnifiedPortfolio({dataDir:dir,btc:new BrowserFutures({dataDir:dir,credentialVault:vault()}),
  publicGet:p.publicGet});
 assert.equal(reloaded.btcSelected,true);
 assert.equal(reloaded.rows[0].selected,true);
 assert.equal(reloaded.get('BTCUSDT').armed,false);
 assert.equal(reloaded.get('ETHUSDT').armed,false);
 assert.equal(reloaded.get('ETHUSDT').api,null);
 assert.equal(reloaded.get('ETHUSDT').config.marginUSDT,btc.config.marginUSDT);
});
test('Neither BTC nor alt Futures can arm without exact operator consent',async t=>{
 const {p}=fixture(t);await p.add('ETHUSDT');
 await assert.rejects(()=>p.enable('BTCUSDT','CHAP NHAN ETHUSDT FUTURES'),/Chưa xác nhận/);
 await assert.rejects(()=>p.enable('ETHUSDT','CHAP NHAN BTC FUTURES'),/Chưa xác nhận/);
 await assert.rejects(()=>p.enableSelected('INVALID'),/Cần xác nhận/);
 assert.equal(p.get('BTCUSDT').armed,false);
 assert.equal(p.get('ETHUSDT').armed,false);
});
test('An unrelated coin remains excluded from approved managed positions',async t=>{
 const {p}=fixture(t);await p.add('ETHUSDT');await p.add('SOLUSDT');
 assert.deepEqual(p.approvedOthers('ETHUSDT'),[]);
 const eth=p.get('ETHUSDT');
 eth.activeProtection={entry:{symbol:'ETHUSDT',clientPrefix:'OCCM-abcdef01234567'},
  stop:{id:'1'},tps:[{id:'2'}]};
 assert.deepEqual(p.approvedOthers('BTCUSDT'),['ETHUSDT']);
 eth.halted=true;
 assert.deepEqual(p.approvedOthers('BTCUSDT'),[]);
 await assert.rejects(()=>p.inspectPeers('BTCUSDT'),/chưa xác minh/);
});
test('Cannot remove a coin without two live Binance FLAT reads, never from cached account',async t=>{
 const {p}=fixture(t);await p.add('ETHUSDT');
 await assert.rejects(()=>p.remove('ETHUSDT'),/kết nối/);
 const peer=p.get('ETHUSDT');
 let times=0;
 peer.api={close(){}};
 peer.inspect=async()=>{times++;return {positionBTC:times===2?0.01:0,openOrders:0,openAlgos:0}};
 await assert.rejects(()=>p.remove('ETHUSDT'),/Binance còn vị thế/);
 assert.equal(p.get('ETHUSDT'),peer);
 assert.equal(times,2);
 peer.inspect=async()=>({positionBTC:0,openOrders:0,openAlgos:0});
 await p.remove('ETHUSDT');
 assert.equal(p.get('ETHUSDT'),null);
});
test('Two simultaneous OCC entry signals share one serialization lock',async t=>{
 const {p,btc}=fixture(t,{now:1_800_000});await p.add('ETHUSDT');
 const peer=p.get('ETHUSDT');peer.armed=true;
 let concurrent=0,maxConcurrent=0,calls=0;
 peer.signal=async()=>{concurrent++;calls++;maxConcurrent=Math.max(concurrent,maxConcurrent);
  await new Promise(resolve=>setTimeout(resolve,5));concurrent--;};
 btc.armed=true;btc.signal=peer.signal;
 const bar={side:'LONG',time:1_700_000,barTime:800_000,eligible:true};
 await Promise.all([p.handleSignal('ETHUSDT',bar,true),p.handleSignal('BTCUSDT',bar,true)]);
 assert.equal(calls,2);assert.equal(maxConcurrent,1);
 await p.handleSignal('ETHUSDT',{...bar,time:0,barTime:0},true);
 assert.equal(calls,2,'Old signals are never replayed');
});
test('Signed Futures transport remains restricted to exactly one explicitly approved contract',async()=>{
 const make=(allowedSymbols,unifiedConsent)=>new FuturesTransport({
  apiKey:'demo-key',apiSecret:'demo-secret',allowedSymbols,unifiedConsent,environment:'demo'
 });
 assert.throws(()=>make(['ETHUSDT']),/Only explicitly approved/);
 assert.throws(()=>make(['BTCUSDT','ETHUSDT'],'OCC_UNIFIED_SYMBOL_EXECUTOR'),/Only explicitly approved/);
 const eth=make(['ETHUSDT'],'OCC_UNIFIED_SYMBOL_EXECUTOR');
 assert.deepEqual([...eth.allowedSymbols],['ETHUSDT']);
 await assert.rejects(()=>eth.get('/fapi/v3/positionRisk',{symbol:'BTCUSDT'}),/allowlist/);
 const btc=make(['BTCUSDT']);
 assert.deepEqual([...btc.allowedSymbols],['BTCUSDT']);
 await assert.rejects(()=>btc.get('/fapi/v3/positionRisk',{symbol:'ETHUSDT'}),/Only BTCUSDT/);
});
test('Square publisher is never attached to non-BTC executors',async t=>{
 const {p}=fixture(t);await p.add('ETHUSDT');
 const alt=p.get('ETHUSDT'),btc=p.get('BTCUSDT');
 let posts=0;
 alt.setSquarePublisher({onProtected:async()=>{posts++}});
 btc.setSquarePublisher({onProtected:async()=>{posts++}});
 alt.notifySquareProtected({entry:{symbol:'ETHUSDT'}});
 await Promise.resolve();await Promise.resolve();
 assert.equal(posts,0);
 btc.notifySquareProtected({entry:{symbol:'BTCUSDT'}});
 await Promise.resolve();await Promise.resolve();
 assert.equal(posts,1);
});

test('TradFi USDT perpetuals can be added without arming or sending orders',async t=>{
 const {p}=fixture(t);
 for(const symbol of ['XAUUSDT','XAGUSDT']){
  await p.add(symbol);
  assert.equal(p.get(symbol).armed,false);
  assert.equal(p.get(symbol).api,null);
 }
});

test('Full per-symbol form accepts and persists comma SL buffer without changing other symbols',async t=>{
 const {p,btc,dir}=fixture(t);
 await p.add('ETHUSDT');await p.add('SOLUSDT');
 const eth=p.get('ETHUSDT');
 p.configure('ETHUSDT',{...eth.config,marginUSDT:250,slPercent:.8,tp1Val:1.5,tp2Val:3,tp3Val:5,stepStopEnabled:true,stepStopBufferPct:'0,2'});
 assert.equal(eth.config.stepStopBufferPct,.2);
 assert.equal(eth.config.slPercent,.8);
 assert.equal(eth.config.stepStopEnabled,true);
 assert.equal(btc.config.stepStopBufferPct,0);
 assert.equal(p.get('SOLUSDT').config.stepStopBufferPct,0);
 p.configure('ETHUSDT',{leverage:7});
 assert.equal(eth.config.stepStopBufferPct,.2);
 const reload=new BrowserFutures({dataDir:dir,symbol:'ETHUSDT',credentialVault:vault()});
 assert.equal(reload.config.stepStopBufferPct,.2);
 for(const stepStopBufferPct of ['',-1,100,'abc'])
  assert.throws(()=>p.configure('ETHUSDT',{stepStopBufferPct}));
 assert.throws(()=>p.configure('ETHUSDT',{unknownSetting:1}),/trường/);
 assert.equal(eth.config.stepStopBufferPct,.2);
});
test('Backtest applies only the reviewed symbol and settings, never activates AUTO',async t=>{
 const {p,btc,dir}=fixture(t);await p.add('ETHUSDT');
 const eth=p.get('ETHUSDT'),original={...btc.config};
 const payload={confirmation:'APPLY_ETHUSDT',expected:{...eth.config},config:{...eth.config,marginUSDT:250,stepStopEnabled:true,stepStopBufferPct:.2,continuationEnabled:true}};
 assert.throws(()=>p.applyBacktest('BTCUSDT',payload),/sai mã/);
 assert.throws(()=>p.applyBacktest('ETHUSDT',{...payload,config:{...payload.config,capital:10}}),/thông số/);
 for(const [key,val] of [['autoEnableRequest',{}],['armed',true],['busy',true],['pendingLimit',{}],['account',{positionBTC:1,openOrders:0,openAlgos:0}]]){
  const prior=eth[key];eth[key]=val;
  assert.throws(()=>p.applyBacktest('ETHUSDT',payload),/AUTO|đối soát/);
  eth[key]=prior;
 }
 assert.deepEqual(eth.config,payload.expected);
 p.applyBacktest('ETHUSDT',payload);
 assert.deepEqual(JSON.parse(readFileSync(eth.path)),payload.config);
 assert.throws(()=>p.applyBacktest('ETHUSDT',payload),/vừa thay đổi/);
 assert.deepEqual(btc.config,original);
 assert.ok(!eth.armed&&!eth.autoEnableRequest);
 p.applyBacktest('BTCUSDT',{...payload,confirmation:'APPLY_BTCUSDT',expected:original});
 assert.deepEqual(btc.config,payload.config);assert.ok(!btc.armed);
});

test('Shared OCC defaults follow new symbols, respect overrides, support relinking and restart',async t=>{
 const {p,btc,dir}=fixture(t);
 const profile={...btc.config,marginUSDT:125,leverage:4,stepStopEnabled:true,stepStopBufferPct:'0,2',continuationEnabled:true,continuationMarginUSDT:45,reverseOnSignal:true};
 p.saveDefault(profile,null);
 await p.add('ETHUSDT');await p.add('SOLUSDT');
 const eth=p.get('ETHUSDT'),sol=p.get('SOLUSDT');
 assert.equal(eth.config.stepStopBufferPct,.2);assert.equal(eth.config.continuationEnabled,true);
 assert.equal(eth.config.marginUSDT,125);assert.equal(eth.armed,false);
 p.configure('SOLUSDT',{marginUSDT:70});
 const changed=p.saveDefault({...profile,marginUSDT:250},p.defaultConfig);
 assert.deepEqual(changed.updated,['BTCUSDT','ETHUSDT']);
 assert.equal(sol.config.marginUSDT,70);assert.equal(eth.config.marginUSDT,250);
 const reload=()=>new UnifiedPortfolio({dataDir:dir,btc:new BrowserFutures({dataDir:dir,credentialVault:vault()}),publicGet:p.publicGet});
 const q=reload();
 assert.equal(q.get('ETHUSDT').config.marginUSDT,250);assert.equal(q.get('SOLUSDT').config.marginUSDT,70);
 q.useDefault('SOLUSDT',q.defaultConfig);
 q.useDefault('BTCUSDT',q.defaultConfig);
 assert.equal(q.btc.config.marginUSDT,250);
 q.btc.setReverseOnSignal(false);
 const r=reload();assert.equal(r.btc.inheritDefault,false);
 assert.equal(r.get('SOLUSDT').inheritDefault,true);
 r.saveDefault({...profile,marginUSDT:55},r.defaultConfig);
 assert.equal(r.get('SOLUSDT').config.marginUSDT,55);assert.equal(r.btc.config.marginUSDT,250);
});
test('Default updates reject pending AUTO, stale profiles and busy accounts without partial changes',async t=>{
 const {p,btc}=fixture(t);
 await p.add('ETHUSDT');await p.add('SOLUSDT');
 const eth=p.get('ETHUSDT'),sol=p.get('SOLUSDT'),old=eth.config;
 const next={...btc.config,marginUSDT:100};
 for(const [k,v] of [['armed',true],['autoEnableRequest',{}],['pendingLimit',{}],['account',{positionBTC:0,openOrders:1,openAlgos:0}]]){
  const previous=sol[k];sol[k]=v;
  assert.throws(()=>p.saveDefault(next,null),/SOLUSDT/);
  assert.equal(p.defaultConfig,null);assert.deepEqual(eth.config,old);sol[k]=previous;
 }
 assert.throws(()=>p.saveDefault({...next,marginUSDT:0},null));
 p.saveDefault(next,null);assert.throws(()=>p.saveDefault(next,null),/thay đổi/);
 assert.equal(eth.config.marginUSDT,100);
 p.applyBacktest('ETHUSDT',{expected:eth.config,config:{...next,marginUSDT:42},confirmation:'APPLY_ETHUSDT'});
 assert.equal(eth.inheritDefault,false);
 p.saveDefault({...next,marginUSDT:300},p.defaultConfig);assert.equal(eth.config.marginUSDT,42);
});
