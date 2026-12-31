import {continuationHistory,hasContinuation} from './futures-continuation.mjs';
// One-screen, per-symbol OCC trade coordinator. Reuses the same BrowserFutures,
// OCCSignalEngine, LIMIT, reversal and exchange-side protection as BTCUSDT.
// All futures mutations remain opt-in, symbol-scoped and fail-closed.
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {BrowserFutures} from './futures-browser-service.mjs';
import {OCCSignalEngine} from './occ-signal-engine.mjs';
import {EntryComparisonMarket} from './entry-comparison-market.mjs';
import {BinanceFeed} from './server-feed.mjs';
import {BtcMarketQuote} from './btc-market-quote.mjs';
import {defaultLiveConfig,validateLiveConfig} from './futures-sizing.mjs';
import {LiveStatsLedger,listOCCLedgers} from './binance-live-stats.mjs';
import {activateSymbol,maintainAdoptedOrders} from './futures-symbol-auto.mjs';
import {syncOCCPnlHistory} from './futures-live-history.mjs';

const MARKET='https://fapi.binance.com';
export const validSymbol=s=>typeof s==='string'&&/^[A-Z0-9]{2,20}USDT$/.test(s);
const MAX_ADDITIONAL_SYMBOLS=12;
const PEER_QUOTE_MAX_AGE_MS=5000;
// Every symbol uses the same encrypted Binance credentials. Peers may read
// that vault to verify a restart binding, but never replace or delete it.
const sharedReadOnlyVault=btc=>({
 exists:()=>Boolean(btc.vault?.exists()),
 load:()=>btc.vault?.load()??null,
 save:()=>{},delete:()=>{}
});
export class UnifiedPortfolio{
 constructor({dataDir,btc,clock=Date.now,monotonicClock=()=>performance.now(),publicGet=null,onMarketQuote=()=>{},entryComparisons=null,feedFactory=callbacks=>new BinanceFeed(callbacks)}){
  if(!btc||!btc.symbol||btc.symbol!=='BTCUSDT')throw Error('Canonical BTC executor required');
  this.dir=resolve(dataDir);this.file=resolve(this.dir,'unified-symbols.json');
  this.btc=btc;this.clock=clock;this.monotonicClock=monotonicClock;
  this.publicGet=publicGet||this.fetchMarket.bind(this);
  this.peers=new Map();this.engines=new Map();this.marketCache=null;this.marketAt=0;
  this.pnlArchives=new Map();
  this.onMarketQuote=onMarketQuote;this.feedFactory=feedFactory;this.feeds=new Map();this.marketQuotes=new Map();
  this.entryComparisons=entryComparisons;this.comparisonMarkets=new Map();
  this.telegramEpoch=0;this.feedsStarted=false;this.maintenance=new Map();this.seenSignals=new Map();this.lastSignals=new Map();
  this.lock=Promise.resolve();this.busy=false;this.scanning=false;this.monitoring=false;
  this.reconcileSweep=null;this.reconciliationStopped=false;this.reconcileRetries=new WeakMap();this.watchRetries=new WeakMap();
  this.lastScanAt=null;this.events=[];this.configError=null;
  const saved=existsSync(this.file)?JSON.parse(readFileSync(this.file,'utf8')):{symbols:[]};
  if(!Array.isArray(saved.symbols)||saved.symbols.length>MAX_ADDITIONAL_SYMBOLS)
   throw Error('Invalid unified symbols file: manual review required');
  this.defaultConfig=saved.defaultConfig?this.validateDefault(saved.defaultConfig):null;
  this.rows=[];this.btcSelected=saved.btcSelected===true;
  for(const row of saved.symbols){
   if(!validSymbol(row.symbol)||row.symbol==='BTCUSDT'||this.rows.some(x=>x.symbol===row.symbol))
    throw Error('Invalid or duplicate unified symbol: '+row.symbol);
   this.rows.push({symbol:row.symbol,selected:row.selected===true});
  }
  for(const row of this.rows)this.createPeer(row.symbol);
  // BTC has no per-symbol override until its settings have been saved.
  if(!existsSync(btc.path))btc.inheritDefault=true;
  // For older peer files an explicit link is required: a copied config and
  // a manual override cannot be reliably distinguished.
  for(const s of this.sessions().values())if(s.inheritDefault&&this.defaultConfig)s.config={...this.defaultConfig};
  btc.managedOtherSymbols=()=>this.approvedOthers('BTCUSDT');
 }
 log(symbol,type,message){
  this.events.push({at:this.clock(),symbol,type,message:String(message).slice(0,180)});
  this.events=this.events.slice(-40);
  this.get(symbol)?.log(type,message);
 }
 approvedOthers(except){
  const list=[];
  for(const [symbol,s] of this.sessions()){
   if(symbol===except)continue;
   const cp=s.activeProtection||s.previousProtection;
   if(!s.halted&&(!cp?.phase||cp.phase==='PROTECTED')&&cp?.entry?.symbol===symbol&&
      cp?.stop&&!cp?.inFlight)list.push(symbol);
  }
  return list;
 }
 sessions(){return new Map([['BTCUSDT',this.btc],...this.peers]);}
 pnlHistorySessions(){
  const sessions=this.sessions(),source=this.btc.api;
  if(!source?.key||!source.secret)return sessions;
  for(const {symbol,path} of listOCCLedgers(this.dir)){
   if(sessions.has(symbol))continue;
   let archive=this.pnlArchives.get(symbol);
   if(!archive){
    archive={archived:true,complete:false,refreshOCCPnlHistory:()=>this.refreshArchivedPnl(symbol,path,archive)};
    this.pnlArchives.set(symbol,archive);
   }
   if(!archive.complete)sessions.set(symbol,archive);
  }
  return sessions;
 }
 async refreshArchivedPnl(symbol,path,archive){
  // A retired symbol only gets access to signed GETs for its own ledger.
  // Completed historical scans can return without even opening a transport.
  const source=this.btc.api;
  const current=()=>source?.key&&source.secret&&source===this.btc.api&&this.pnlArchives.get(symbol)===archive;
  if(!current())return null;
  let transport;
  const ledger=new LiveStatsLedger(path,{symbol});
  const reader={get:async(endpoint,params)=>{
   if(!current())throw Error('Đã thay đổi kết nối lịch sử '+symbol);
   transport??=this.btc.transportFactory({apiKey:source.key,apiSecret:source.secret,environment:'production',
    allowedSymbols:[symbol],unifiedConsent:'OCC_UNIFIED_SYMBOL_EXECUTOR',productionConsent:'I_ACCEPT_LIVE_BTCUSDT'});
   const response=await transport.get(endpoint,params);
   if(!current())throw Error('Đã thay đổi kết nối lịch sử '+symbol);
   return response;
  }};
  try{
   const result=await syncOCCPnlHistory(reader,ledger,{archived:true,groupAliases:continuationHistory({intentPath:resolve(this.dir,symbol==='BTCUSDT'?'futures-live-intent.json':'futures-'+symbol+'-intent.json')}).aliases});
   if(current()&&result.archiveComplete)archive.complete=true;
   return result;
  }
  finally{try{transport?.close();}finally{ledger.close();}}
 }
 get(symbol){
  if(symbol==='BTCUSDT')return this.btc;
  return this.peers.get(symbol)||null;
 }
 createPeer(symbol){
  const peer=new BrowserFutures({
   dataDir:this.dir,symbol,credentialVault:sharedReadOnlyVault(this.btc),
   managedOtherSymbols:()=>this.approvedOthers(symbol)
  });
  this.peers.set(symbol,peer);
  return peer;
 }
 // Public feeds run even with AUTO OFF, so enabling never starts a delayed
 // REST warmup that absorbs the next closed candle as historical data.
 startFeeds(){
  this.feedsStarted=true;
  for(const symbol of this.peers.keys())this.startFeed(symbol);
 }
 attachMarket(symbol,{feed,engine,quote}){
  if(!this.get(symbol))throw Error('Unknown market symbol');
  this.feeds.set(symbol,feed);this.engines.set(symbol,engine);this.marketQuotes.set(symbol,quote);
 }
 comparisonMarket(symbol){
  if(!this.comparisonMarkets.has(symbol)){
   this.comparisonMarkets.set(symbol,new EntryComparisonMarket(symbol,this.entryComparisons,()=>this.engines.get(symbol)));
  }
  return this.comparisonMarkets.get(symbol);
 }
 startFeed(symbol){
  if(!this.peers.has(symbol)||this.feeds.has(symbol))return;
  const quote=new BtcMarketQuote({symbol,clock:this.clock,maxAgeMs:PEER_QUOTE_MAX_AGE_MS});
  const comparison=this.comparisonMarket(symbol);
  let feed;
  const current=()=>this.feeds.get(symbol)===feed;
  feed=this.feedFactory({symbol,clock:this.clock,
   onStatus:state=>{
    if(!current())return;
    this.onMarketQuote(symbol);
    const engine=this.engines.get(symbol);
    if(engine){engine.setHealthy(state.state==='live');engine.setRunning(engine.ready&&state.state==='live');}
    this.log(symbol,'FEED_STATUS',state.state+' · '+state.message);
    comparison.notify('status',state.state==='live',feed.now?.()??this.clock());
   },
   onReady:data=>{
    if(!current())return;
    const engine=new OCCSignalEngine({symbol});
    engine.warmup(data.h4,data.m15,data.now);
    engine.setHealthy(false);engine.setRunning(false);this.engines.set(symbol,engine);
    this.log(symbol,'WARMUP','Đã đồng bộ nến; chờ WebSocket trực tiếp. Không giao dịch nến lịch sử.');
   },
   onTrade:trade=>{
    if(!current())return;
    if(quote.updateTrade(trade))this.onMarketQuote(symbol);
    if(feed.healthy())comparison.notify('trade',trade);
   },
   onH4Open:(bar,now)=>{if(current())comparison.notify('open',bar,now);},
   onMark:mark=>{if(current()&&quote.updateMark(mark))this.onMarketQuote(symbol);},
   onCandle:(bar,opts)=>{
    if(!current())return;
    const engine=this.engines.get(symbol);if(!engine?.ready)return;
    const live=opts.live===true&&feed.healthy();
    const previousBar=engine.lastCandleTime;
    const signal=engine.onCandle(bar,{...opts,live});
    this.lastScanAt=this.clock();
    const executionSignal=signal||engine.continuationSignal;
    if(executionSignal&&(signal||this.get(symbol)?.config.continuationEnabled)){
     const generation=feed.generation;
     this.handleSignal(symbol,executionSignal,
      ()=>current()&&feed.generation===generation&&this.engines.get(symbol)===engine&&feed.healthy(),
      ()=>quote.snapshot({healthy:feed.healthy(),state:feed.state}))
      .catch(e=>this.log(symbol,'SIGNAL_ERROR',e.message));
    }
    if(engine.lastCandleTime!==previousBar)comparison.notify('close',bar,signal,live,opts.observedAt);
   }
  });
  this.feeds.set(symbol,feed);this.marketQuotes.set(symbol,quote);
  Promise.resolve().then(()=>{if(current())return feed.connect();})
   .catch(e=>this.log(symbol,'FEED_ERROR',e.message));
 }
 stopFeeds(){
  this.feedsStarted=false;
  const feeds=[...this.feeds.values()];this.feeds.clear();
  for(const feed of feeds)feed.disconnect();
  for(const comparison of this.comparisonMarkets.values())comparison.release();
  this.comparisonMarkets.clear();
  this.engines.clear();
  for(const symbol of this.marketQuotes.keys())this.onMarketQuote(symbol);
  this.marketQuotes.clear();
 }
 marketSnapshot(symbol){
  const feed=this.feeds.get(symbol);
  const quote=this.marketQuotes.get(symbol)??new BtcMarketQuote({
   symbol,clock:this.clock,maxAgeMs:symbol==='BTCUSDT'?undefined:PEER_QUOTE_MAX_AGE_MS
  });
  const snapshot=quote.snapshot({healthy:feed?.healthy()??false,state:feed?.state??'disconnected'});
  return {...snapshot,maxAgeMs:quote.maxAgeMs,price:snapshot.lastPrice,at:snapshot.lastReceivedAt};
 }
 chartTickSize(symbol){
  const feed=this.feeds.get(symbol);
  if(feed?.tickSize)return feed.tickSize;
  const settings=this.marketCache?.symbols.find(row=>row.symbol===symbol);
  const tick=settings?.filters?.find(filter=>filter.filterType==='PRICE_FILTER')?.tickSize;
  return Number.isFinite(Number(tick))&&Number(tick)>0?String(tick):null;
 }
 chartLiveSnapshot(symbol){
  const feed=this.feeds.get(symbol);
  const serverTime=feed?.now?.()??this.clock();
  const {state,live,lastPrice,lastExchangeAt}=this.marketSnapshot(symbol);
  return {symbol,state,live,serverTime,lastPrice,lastExchangeAt,tickSize:this.chartTickSize(symbol),
   candle:feed?.liveChartCandle?.(serverTime)??null,closedCandle:feed?.closedM15??null};
 }
 secondCandleSnapshot(symbol,since=0){
  const feed=this.feeds.get(symbol);
  const exchangeNow=feed?.now?.();
  const serverTime=Math.floor((Number.isSafeInteger(exchangeNow)?exchangeNow:this.clock())/1000);
  const {state,live,lastPrice,lastExchangeAt}=this.marketSnapshot(symbol);
  const history=feed?.secondCandles?.read(serverTime,since)??{earliestTime:null,candles:[]};
  return {symbol,state,live,serverTime,lastPrice,lastExchangeAt,tickSize:this.chartTickSize(symbol),...history};
 }
 marketStatus(symbol){
  const feed=this.feeds.get(symbol),engine=this.engines.get(symbol);
  const healthy=Boolean(feed?.healthy());
  return {state:feed?.state||'disconnected',message:feed?.message||'',healthy,ready:healthy&&engine?.ready===true,
   lastCandleTime:engine?.lastCandleTime??null};
 }
 validateDefault(config){
  const keys=Object.keys(defaultLiveConfig);
  if(!config||Object.keys(config).length!==keys.length||keys.some(k=>!Object.hasOwn(config,k)||
     (typeof defaultLiveConfig[k]==='number'&&!(typeof config[k]==='number'||typeof config[k]==='string'&&config[k].trim()))))
   throw Error('Cấu hình mặc định thiếu hoặc sai thông số OCC');
  return validateLiveConfig(config);
 }
 assertDefaultEditable(s){
  const a=s.account;
  if(s.armed||s.autoEnableRequest||s.busy||s.halted||s.activeProtection||s.previousProtection||s.pendingLimit||
     s.adoptedEntries||hasContinuation(s)||s.hasPendingStepStop()||
     (a&&[a.positionBTC,a.openOrders,a.openAlgos].some(v=>Number(v)!==0)))
   throw Error(s.symbol+' đang AUTO, bận hoặc còn vị thế/lệnh. Tắt AUTO và đối soát trước khi đổi cấu hình.');
 }
 saveDefault(config,expected){
  const next=this.validateDefault(config);
  if(JSON.stringify(expected)!==JSON.stringify(this.defaultConfig))throw Error('Mặc định đã thay đổi. Mở lại để kiểm tra.');
  const linked=[...this.sessions().values()].filter(s=>s.inheritDefault);
  for(const s of linked)this.assertDefaultEditable(s);
  // One atomic file update for all linked symbols. Their own files retain
  // the link flag and a fallback; custom saves replace it atomically.
  this.persist(next);
  this.defaultConfig=next;
  for(const s of linked)s.config={...next};
  return {config:next,updated:linked.map(s=>s.symbol)};
 }
 useDefault(symbol,expected){
  const s=this.get(symbol);
  if(!s||!this.defaultConfig)throw Error('Hãy lưu cấu hình mặc định trước.');
  if(JSON.stringify(expected)!==JSON.stringify(this.defaultConfig))throw Error('Mặc định đã thay đổi. Vui lòng kiểm tra lại.');
  this.assertDefaultEditable(s);
  s.saveConfig(this.defaultConfig,{inheritDefault:true});
  this.log(symbol,'CONFIG_SAVED','Đã chuyển sang dùng cấu hình mặc định');
  return {symbol,config:s.config};
 }
 persist(defaultConfig=this.defaultConfig){
  mkdirSync(this.dir,{recursive:true,mode:0o700});
  const temp=this.file+'.pending';
  writeFileSync(temp,JSON.stringify({symbols:this.rows,btcSelected:this.btcSelected,defaultConfig},null,2),{mode:0o600});
  renameSync(temp,this.file);
 }
 async fetchMarket(path,params={}){
  if(!['/fapi/v1/exchangeInfo','/fapi/v1/klines','/fapi/v1/ticker/price'].includes(path))
   throw Error('Only public Futures market reads permitted');
  const url=MARKET+path+'?'+new URLSearchParams(params);
  const response=await fetch(url,{signal:AbortSignal.timeout(12000),cache:'no-store'});
  if(!response.ok)throw Error('Binance public market '+response.status);
  return response.json();
 }
 async exchangeInfo(){
  if(!this.marketCache||this.clock()-this.marketAt>3600000){
   const value=await this.publicGet('/fapi/v1/exchangeInfo');
   if(!Array.isArray(value?.symbols))throw Error('Binance exchangeInfo invalid');
   this.marketCache=value;this.marketAt=this.clock();
  }
  return this.marketCache;
 }
 async verifyContract(symbol){
  if(!validSymbol(symbol))throw Error('Mã Futures USDT không hợp lệ');
  const info=await this.exchangeInfo();
  const market=info.symbols.find(row=>row.symbol===symbol&&['PERPETUAL','TRADIFI_PERPETUAL'].includes(row.contractType)&&
    row.status==='TRADING'&&row.quoteAsset==='USDT'&&row.marginAsset==='USDT');
  if(!market)throw Error(symbol+' không phải USDT Perpetual đang giao dịch trên Binance');
  return market;
 }
 async add(symbol,assertCurrent=()=>{}){
  symbol=String(symbol||'').trim().toUpperCase();
  if(!validSymbol(symbol)||symbol==='BTCUSDT')throw Error('Nhập mã USDT Perpetual khác BTCUSDT');
  if(this.peers.has(symbol))return this.status();
  if(this.rows.length>=MAX_ADDITIONAL_SYMBOLS)throw Error('Tối đa '+MAX_ADDITIONAL_SYMBOLS+' coin bổ sung để kiểm soát Binance rate limit');
  await this.verifyContract(symbol);
  assertCurrent();
  if(this.peers.has(symbol))return this.status();
  if(this.rows.length>=MAX_ADDITIONAL_SYMBOLS)throw Error('Đã đủ số mã theo dõi');
  this.pnlArchives.delete(symbol);
  const peer=this.createPeer(symbol);
  if(existsSync(peer.ledgerPath)){
   // The previous retirement only covered trades before this re-add. Reset
   // it locally even if subsequent signed reads fail before the next removal.
   try{
    const ledger=new LiveStatsLedger(peer.ledgerPath,{symbol});
    try{ledger.markOCCPnlWindow('occ_pnl_archived_at',0);}finally{ledger.close();}
   }catch(error){this.log(symbol,'PNL_HISTORY_ERROR',error.message);}
  }
  try{
   if(!existsSync(peer.path)||peer.inheritDefault){
    peer.saveConfig(this.defaultConfig??{...this.btc.config,stepStopEnabled:false,continuationEnabled:false},{inheritDefault:true});
   }
  }catch(e){this.peers.delete(symbol);peer.close();throw e;}
  this.rows.push({symbol,selected:false});this.persist();
  if(this.feedsStarted)this.startFeed(symbol);
  this.log(symbol,'ADDED','Đã thêm coin; AUTO mặc định OFF');
  // A selected coin must be viewable before AUTO is armed. Connections here
  // perform authenticated reads only; no futures order is sent.
  if(this.btc.api)try{await this.connectPeers();}
  catch(e){this.log(symbol,'READONLY_CONNECT_FAILED',e.message);}
  return this.status();
 }
 async remove(symbol,assertCurrent=()=>{}){
  const s=this.peers.get(symbol);
  if(!s)throw Error('Không có coin trong danh sách');
  const api=s.api;
  const assertRemovable=()=>{
   assertCurrent();
   if(this.peers.get(symbol)!==s||s.armed||s.autoEnableRequest||s.busy||s.pendingLimit||s.adoptedEntries||s.activeProtection||s.previousProtection||s.halted)
    throw Error('Coin có vị thế hoặc checkpoint chưa đối soát; không được xóa');
   if(!api||s.api!==api)throw Error('Phải kết nối và xác minh Binance trước khi xóa coin');
  };
  assertRemovable();
  // Never infer FLAT from a stale account snapshot. Read real exchange twice.
  const verifyFlat=async()=>{
   const a=await s.inspect();
   if(a.positionBTC!==0||a.openOrders!==0||a.openAlgos!==0)
    throw Error('Binance còn vị thế hoặc STOP/TP '+symbol+'; không xóa');
  };
  await verifyFlat();
  if(existsSync(s.ledgerPath)||existsSync(s.protectionPath)){
   // Save recent fills while this signed session is still available. A later
   // archive pass can recover them if Binance is temporarily unavailable.
   try{await s.refreshOCCPnlHistory({recentOnly:true});}
   catch(error){this.log(symbol,'PNL_HISTORY_ERROR',error.message);}
  }
  assertRemovable();await verifyFlat();assertRemovable();
  s.close();const feed=this.feeds.get(symbol);this.feeds.delete(symbol);feed?.disconnect();
  this.comparisonMarkets.get(symbol)?.release();this.comparisonMarkets.delete(symbol);
  this.peers.delete(symbol);this.engines.delete(symbol);this.marketQuotes.delete(symbol);this.lastSignals.delete(symbol);
  this.rows=this.rows.filter(x=>x.symbol!==symbol);this.persist();
  this.onMarketQuote(symbol);
  this.log(symbol,'REMOVED','Đã xác minh Binance FLAT và sạch lệnh; giữ dữ liệu kiểm toán trên ổ đĩa');
  return this.status();
 }
  select(symbol,yes){
  if(typeof yes!=='boolean')throw Error('AUTO coin phải là ON hoặc OFF');
  if(symbol==='BTCUSDT'){this.btcSelected=yes;this.persist();if(!yes)this.btc.disarm();
   return this.status();}
  if(!this.peers.has(symbol))throw Error('Coin chưa được thêm');
  const row=this.rows.find(x=>x.symbol===symbol);
  row.selected=yes;this.persist();
  if(!yes)this.get(symbol).disarm();
  this.log(symbol,'AUTO_SELECTED',yes?'Đã chọn cho AUTO tổng':'Bỏ chọn AUTO; bảo vệ SL/TP giữ nguyên');
  return this.status();
 }
 applyBacktest(symbol,{confirmation,config,expected},btcPrice){
  const s=this.get(symbol);
  if(!s||confirmation!=='APPLY_'+symbol)throw Error('Xác nhận sai mã giao dịch');
  if(s.armed||s.autoEnableRequest)throw Error('Tắt AUTO và hủy yêu cầu AUTO đang chờ của '+symbol+' trước khi nạp');
  const a=s.account;
  if(s.busy||s.activeProtection||s.previousProtection||s.pendingLimit||
    (a&&[a.positionBTC,a.openOrders,a.openAlgos].some(v=>Number(v)!==0)))
   throw Error(symbol+' đang bận hoặc còn vị thế/lệnh. Hãy đối soát trước khi nạp.');
  const keys=Object.keys(defaultLiveConfig);
  if(!config||Object.keys(config).length!==keys.length||
     keys.some(k=>!Object.hasOwn(config,k)||typeof config[k]!==typeof defaultLiveConfig[k]))
   throw Error('Bộ test thiếu hoặc sai thông số OCC');
  const current={...defaultLiveConfig,...s.config};
  if(keys.some(k=>current[k]!==expected?.[k]))throw Error('Cấu hình vừa thay đổi. Mở lại để kiểm tra.');
  const next=validateLiveConfig(config);
  if(symbol==='BTCUSDT'){
   const preview=s.sizingPreview(next,btcPrice);
   if(preview.status==='invalid')throw Error(preview.message);
  }
  s.saveConfig(next);
  this.log(symbol,'CONFIG_SAVED','Đã nạp cấu hình OCC từ Backtest · AUTO OFF');
  return {symbol,config:s.config};
 }
 configure(symbol,config){
  const s=this.get(symbol);
  if(!s||symbol==='BTCUSDT')throw Error('Sử dụng cài đặt BTC gốc cho BTCUSDT');
  const allowed=['side','marginUSDT','leverage','slPercent','tpMode','tp1Val',
   'tp2Val','tp3Val','tp1Qty','tp2Qty','reverseOnSignal','stepStopEnabled','stepStopBufferPct','entryMode','limitBasis',
   'limitOffsetPct','limitWaitSeconds','continuationEnabled','continuationMarginUSDT','continuationMaxAdds'];
  if(!config||typeof config!=='object'||Object.keys(config).some(k=>!allowed.includes(k)))
   throw Error('Cấu hình coin có trường không hợp lệ');
  s.saveConfig(validateLiveConfig({...s.config,...config}));
  this.log(symbol,'CONFIG_SAVED','Thông số ký quỹ, leverage, SL/TP và OCC riêng đã được lưu');
  return this.status();
 }
 // No simultaneous order mutations across symbols. Each execution reads a
 // fresh account balance after the previous one has completed.
 serial(fn){
  const task=this.lock.then(async()=>{this.busy=true;
   try{return await fn();}finally{this.busy=false;}});
  this.lock=task.catch(()=>{});
  return task;
 }
 async connectPeer(peer){
  const source=this.btc.api;
  if(!source?.key||!source?.secret)throw Error('Cần kết nối Binance Futures');
  if(peer.connecting)throw Error(peer.symbol+' đang xác minh kết nối API');
  if(peer.api?.key===source.key&&peer.api.secret===source.secret)return;
  if(peer.armed||peer.busy||(peer.pendingLimit&&peer.api))
   throw Error(peer.symbol+' chưa thể đổi kết nối API');
  await peer.connect({apiKey:source.key,apiSecret:source.secret,environment:'production',remember:null});
 }
 async connectPeers(onConnected){
  let firstError;
  for(const peer of this.peers.values()){
   try{
    await this.connectPeer(peer);
    if(onConnected)await onConnected(peer);
   }catch(error){firstError??=error;}
  }
  if(firstError)throw firstError;
 }
 async inspectPeers(except){
  // Only peers with an OCC-owned PROTECTED checkpoint may be present
  // elsewhere in the same Futures account. Verify their orders on Binance.
  const active=[...this.sessions()].filter(([symbol,s])=>symbol!==except&&
    (s.activeProtection||s.previousProtection));
  for(const [symbol,s] of active){
   if(s.halted||!s.canResumeManagedPosition())
    throw Error(symbol+' có checkpoint chưa xác minh. Chọn '+symbol+' và bấm Đối soát '+symbol+' trước khi giao dịch '+except+'.');
   try{await s.verifyManagedPositionForResume();}
   catch(e){throw Error(symbol+' đang chặn '+except+' · '+e.message);}
  }
 }
 async quote(symbol){
  const q=await this.publicGet('/fapi/v1/ticker/price',{symbol});
  const p=Number(q?.price);
  if(q?.symbol!==symbol||!(p>0))throw Error('Giá '+symbol+' chưa được Binance xác minh');
  return p;
 }
 async enable(symbol,confirmation,marketPrice=null){
  const s=this.get(symbol);
  if(!s)throw Error('Coin chưa được thêm');
  if(symbol==='BTCUSDT'&&confirmation!=='CHAP NHAN BTC FUTURES'||
     symbol!=='BTCUSDT'&&confirmation!=='CHAP NHAN '+symbol+' FUTURES')
   throw Error('Chưa xác nhận giao dịch thật '+symbol);
  if(s.armed)return this.status();
  const source=this.btc.api;
  const savedKey=source?null:this.btc.vault?.load?.()?.apiKey;
  if(!source&&!savedKey)throw Error('Cần kết nối Binance Futures trước khi bật AUTO '+symbol);
  const fingerprint=savedKey?createHash('sha256').update(savedKey).digest('hex'):null;
  const request=s.autoEnableRequest??{source,fingerprint,epoch:s.armEpoch,reason:null,retryAt:0,delay:0};
  s.autoEnableRequest=request;
  await this.processEnable(s,request,marketPrice);
  return this.status();
 }
 async processEnable(s,request,marketPrice=null){
  await this.serial(async()=>{
   const current=()=>this.get(s.symbol)===s&&s.autoEnableRequest===request&&
    s.armEpoch===request.epoch&&(!request.source||this.btc.api===request.source)&&!this.reconciliationStopped;
   if(!current()){
    if(s.autoEnableRequest===request)s.autoEnableRequest=null;
    return;
   }
   const assertCurrent=()=>{if(!current())throw Error('Yêu cầu bật AUTO đã dừng hoặc tài khoản đã đổi');};
   try{
    if(!request.source){
     if(!this.btc.api&&!this.btc.connecting)await this.btc.restoreSavedConnection();
     assertCurrent();
     if(!this.btc.api||this.btc.connecting)throw Error(this.btc.error||'Đang kết nối lại tài khoản Binance đã lưu');
     if(createHash('sha256').update(this.btc.api.key).digest('hex')!==request.fingerprint){
      s.autoEnableRequest=null;s.log('AUTO_ENABLE_CANCELLED','Tài khoản Binance đã đổi. Bật lại AUTO để xác nhận mã này.');return;
     }
     request.source=this.btc.api;
    }
    if(s.symbol!=='BTCUSDT')await this.connectPeer(s);
    assertCurrent();
    await activateSymbol(s,{assertCurrent,marketReady:()=>this.marketStatus(s.symbol).ready,
     quote:()=>marketPrice??this.quote(s.symbol)});
    if(s.autoEnableRequest===request)s.autoEnableRequest=null;
   }catch(error){
    if(!current())return;
    if(request.reason!==error.message)s.log('AUTO_ENABLE_WAIT',s.symbol+' · '+error.message);
    request.reason=error.message;request.delay=Math.min((request.delay||1250)*2,30000);
    request.retryAt=this.monotonicClock()+request.delay;
   }
  });
 }
 async disable(symbol){
  const s=this.get(symbol);
  if(!s)throw Error('Coin chưa được thêm');
  s.disarm();
  if(s.pendingLimit)await s.cancelOpenLimit();
  this.log(symbol,'AUTO_OFF','Dừng Entry mới; SL/TP trên Binance được giữ nguyên');
  return this.status();
 }
 async enableSelected(confirmation,btcPrice=null){
  if(confirmation!=='CHAP NHAN AUTO TAT CA')throw Error('Cần xác nhận AUTO nhiều coin bằng tiền thật');
  const chosen=[...(this.btcSelected?['BTCUSDT']:[]),...this.rows.filter(r=>r.selected).map(r=>r.symbol)];
  if(!chosen.length)throw Error('Chưa bật AUTO cho coin nào trong danh sách');
  for(const symbol of chosen){
   await this.enable(symbol,symbol==='BTCUSDT'?'CHAP NHAN BTC FUTURES':'CHAP NHAN '+symbol+' FUTURES',symbol==='BTCUSDT'?btcPrice:null);
  }
  return this.status();
 }
 async disableAll(){
  this.telegramEpoch++;
  const issues=[];
  for(const [symbol,s] of this.sessions()){
   s.disarm();
   if(s.pendingLimit)try{await s.cancelOpenLimit();}catch(e){issues.push(symbol+': '+e.message);}
  }
  if(issues.length)throw Error(issues.join(' | '));
  return this.status();
 }
 async handleSignal(symbol,signal,feedHealthy,quoteProvider=null){
  const s=this.get(symbol);if(!s||!signal)return;
  // Capture AUTO and the feed generation at detection, not after a queue wait.
  // An OFF -> ON cycle or reconnect must not resurrect a previously queued cross.
  const armedAtDetection=s.armed,armEpoch=s.armEpoch;
  const sourceFeed=this.feeds.get(symbol),generation=sourceFeed?.generation;
  const detectedAt=this.clock();
  // Signal/candle timestamps belong to Binance UTC, not the PC's wall clock.
  // Keep a monotonic queue age as well, so correcting the PC clock cannot
  // make a signal that waited too long become fresh again.
  const exchangeNow=()=>typeof sourceFeed?.now==='function'?sourceFeed.now():this.clock();
  const detectedExchangeAt=exchangeNow(),detectedMono=this.monotonicClock();
  const initialAge=detectedExchangeAt-Number(signal.time);
  const key=Number.isSafeInteger(signal.barTime)?symbol+':'+signal.barTime+':'+signal.side+':'+(signal.kind||'CROSS'):null;
  if(key&&this.seenSignals.has(key))return;
  if(key){this.seenSignals.set(key,detectedAt);if(this.seenSignals.size>512)this.seenSignals.delete(this.seenSignals.keys().next().value);}
  const latest={id:signal.id,barTime:signal.barTime,time:signal.time,side:signal.side,
   candleClose:signal.candleClose,detectedAt,detectedExchangeAt,
   status:'SIGNAL_DETECTED',message:'Đã nhận nến đóng'};
  this.lastSignals.set(symbol,latest);
  const log=(type,message,details={})=>{
   const previous=s.auditSignal;s.auditSignal=signal;
   try{s.log(type,message,{side:signal.side,...details});}
   finally{s.auditSignal=previous;}
   latest.status=type;latest.message=message;
  };
  const isHealthy=()=>Boolean(typeof feedHealthy==='function'?feedHealthy():feedHealthy)&&
   (!sourceFeed||(this.feeds.get(symbol)===sourceFeed&&sourceFeed.generation===generation&&sourceFeed.healthy()));
  const blocked=()=>{
   const currentAge=exchangeNow()-Number(signal.time),elapsed=this.monotonicClock()-detectedMono;
   const validTime=Number.isFinite(initialAge)&&Number.isFinite(currentAge)&&
    Number.isFinite(elapsed)&&elapsed>=0&&initialAge>=-5000&&currentAge>=-5000;
   const age=Math.max(currentAge,initialAge+elapsed);
   return !armedAtDetection||!s.armed?'AUTO OFF':s.armEpoch!==armEpoch?'AUTO đã đổi trạng thái sau tín hiệu':
    s.halted?'Khóa an toàn':!isHealthy()?'Feed không khỏe':!signal.eligible?'Engine chưa đủ điều kiện':
    signal.symbol&&signal.symbol!==symbol?'Sai mã tín hiệu':
    !validTime?'Thời gian tín hiệu không hợp lệ':
    age>120000?'Tín hiệu quá 120 giây':null;
  };
  log('SIGNAL_DETECTED',(signal.kind==='CONTINUATION'?'Tiếp diễn OCC M15 ':'OCC M15 ')+signal.side+' · nến đóng '+signal.candleClose,
   {triggerPrice:signal.triggerPrice,candleClose:signal.candleClose,signalDelayMs:initialAge,
    exchangeTime:detectedExchangeAt,localClockOffsetMs:detectedExchangeAt-detectedAt});
  const initialReason=blocked();
  if(initialReason){log('SIGNAL_SKIPPED',initialReason,{reason:initialReason});return;}
  log('SIGNAL_QUEUED','Đợi lượt xử lý; kiểm tra lại dữ liệu và AUTO trước khi gửi');
  return this.serial(async()=>{
   let reason=blocked();
   if(reason){log('SIGNAL_SKIPPED',reason,{reason});return;}
   const previous=s.auditSignal;s.auditSignal=signal;
   try{
    await this.inspectPeers(symbol);
    reason=blocked()||(s.busy?'Đang xử lý thao tác khác trên mã':null);
    if(reason){log('SIGNAL_SKIPPED',reason,{reason});return;}
    latest.queueWaitMs=this.monotonicClock()-detectedMono;
    log('SIGNAL_DISPATCH','Kiểm tra và gửi theo chế độ '+s.config.entryMode,{queueWaitMs:latest.queueWaitMs});
    const result=await s.signal(signal,isHealthy(),quoteProvider,()=>{
     const reason=blocked();if(reason)throw Error(reason);
    });
    const event=s.events.findLast(e=>e.signalId===signal.id&&e.type!=='SIGNAL_DISPATCH');
    if(event){latest.status=event.type;latest.message=event.message;}
    return result;
   }catch(e){log('SIGNAL_ERROR',e.message,{reason:e.message});throw e;}
   finally{
    s.auditSignal=previous;
    if(s.halted)await this.reconcileSession(s,'Sau tín hiệu OCC');
   }
  });
 }
 // Run under the same portfolio queue as entries, reversals and limit polling.
 // A reconciliation failure on one symbol must not cancel the rest of the sweep.
 async reconcileSession(s,reason){
  if(this.reconciliationStopped||!s.api||s.busy||s.connecting)return;
  try{
   const result=await s.autoReconcile();
   const messages={clean:'Binance xác nhận đã về 0 và sạch lệnh',protected:'Đã xác minh bảo vệ trên Binance',
    pending:'Đang theo dõi lệnh OCC'};
   if(result&&messages[result.status])s.log('AUTO_RECONCILE',reason+' · '+messages[result.status]);
   if(result?.status==='clean'||result?.status==='protected'||result?.status==='pending'){
    this.reconcileRetries.delete(s);s.needsProtectionAudit=false;
   }
  }catch(error){
   if(s.halted||s.needsProtectionAudit){
    s.needsProtectionAudit=true;
    const delay=Math.min((this.reconcileRetries.get(s)?.delay||15000)*2,15*60*1000);
    this.reconcileRetries.set(s,{delay,next:this.monotonicClock()+delay});
   }
   s.log('AUTO_RECONCILE_ERROR',reason+' · '+error.message);
  }
 }
 reconcileAll(reason='Định kỳ 15 phút'){
  if(this.reconcileSweep)return this.reconcileSweep;
  const sweep=async()=>{
   const sessions=[...this.sessions().values()].sort((a,b)=>Number(!!b.halted)-Number(!!a.halted));
   for(const s of sessions){
    if(this.reconciliationStopped)break;
    const api=s.api;
    if(!api)continue;
    await this.serial(async()=>{
     if(this.get(s.symbol)===s&&s.api===api)await this.reconcileSession(s,reason);
    });
   }
  };
  this.reconcileSweep=sweep().finally(()=>{this.reconcileSweep=null;});
  return this.reconcileSweep;
 }
 runMaintenance(symbol,method){
  if(!['monitor','pollLimit','watchEntries'].includes(method))throw Error('Unsupported maintenance operation');
  const key=symbol+':'+method;
  if(this.maintenance.has(key))return this.maintenance.get(key);
  // Only one session operation is queued at a time. Account/history refresh
  // stays outside this lock; a 12-symbol sweep cannot sit ahead of a signal.
  const task=this.serial(async()=>{
   const s=this.get(symbol);
   if(!s?.api)return;
   const wasHalted=s.halted;
   try{return method==='watchEntries'?await maintainAdoptedOrders(s):await s[method]();}
   finally{
    const retry=this.reconcileRetries.get(s);
    if((!wasHalted&&s.halted)||(s.needsProtectionAudit&&(!retry||this.monotonicClock()>=retry.next)))
     await this.reconcileSession(s,'Sau khi giám sát lệnh');
   }
  });
  this.maintenance.set(key,task);
  const clear=()=>{if(this.maintenance.get(key)===task)this.maintenance.delete(key);};
  task.then(clear,clear);
  return task;
 }
 async pollLimits(){
  if(this.pollingEntries)return;
  this.pollingEntries=true;
  try{
   for(const [symbol,s] of this.sessions()){
    const request=s.autoEnableRequest;
    if(request&&this.monotonicClock()>=request.retryAt)await this.processEnable(s,request);
    const retry=this.watchRetries.get(s);
    if(s.api&&s.adoptedEntries&&(!retry||this.monotonicClock()>=retry.next)){
     try{await this.runMaintenance(symbol,'watchEntries');this.watchRetries.delete(s);}
     catch(e){
      if(e.message!==retry?.message)this.log(symbol,'ADOPT_ENTRY_WAIT',e.message);
      const delay=Math.min((retry?.delay||1250)*2,30000);
      this.watchRetries.set(s,{message:e.message,delay,next:this.monotonicClock()+delay});
     }
    }
    if(s.api&&s.pendingLimit)
     await this.runMaintenance(symbol,'pollLimit').catch(e=>this.log(symbol,'LIMIT_ERROR',e.message));
   }
  }finally{this.pollingEntries=false;}
 }
 async monitor(){
  if(this.monitoring)return;
  this.monitoring=true;
  try{
   for(const [symbol,s] of this.sessions()){
    if(!s.api)continue;
    if(s.activeProtection)await this.runMaintenance(symbol,'monitor').catch(e=>this.log(symbol,'MONITOR_ERROR',e.message));
    else if(s.halted&&!s.pendingLimit){
     const retry=this.reconcileRetries.get(s);
     if(retry&&this.monotonicClock()>=retry.next)
      await this.serial(()=>this.get(symbol)===s&&this.reconcileSession(s,'Kiểm tra lại trạng thái chưa xác minh'));
    }
    if(symbol!=='BTCUSDT')await s.refreshAccountOverview().catch(e=>this.log(symbol,'ACCOUNT_ERROR',e.message));
   }
  }finally{this.monitoring=false;}
 }
 async detach({stopMarket=false}={}){
  const blocked=[...this.peers.values()].filter(s=>s.pendingLimit);
  if(blocked.length)throw Error('Có LIMIT chưa đối soát: '+blocked.map(x=>x.symbol).join(', '));
  if(stopMarket)this.stopFeeds();
  for(const s of this.peers.values()){s.disarm();s.close();}
 }
 status(){
  const rows=[{symbol:'BTCUSDT',selected:this.btcSelected},...this.rows].map(row=>{
   const s=this.get(row.symbol);const snapshot=s.snapshot();
   const signal=this.lastSignals.get(row.symbol);
   const event=signal?.id?s.events.findLast(e=>e.signalId===signal.id):null;
   return {symbol:row.symbol,selected:row.selected,inheritDefault:!!s.inheritDefault,
    armed:s.armed,credentialSaved:snapshot.credentialSaved,autoRequested:!!s.autoEnableRequest,autoWaitReason:s.autoEnableRequest?.reason,adoptedEntries:snapshot.adoptedEntries,connected:snapshot.connected,halted:s.halted,busy:s.busy,
    error:s.error,config:s.config,market:this.marketStatus(row.symbol),
    lastSignal:signal?{...signal,...(event?{status:event.type,message:event.message}:{})}:null,
    continuation:snapshot.continuation,pendingLimit:snapshot.pendingLimit,protectedPosition:snapshot.protectedPosition,
    canResumeManaged:snapshot.canResumeManaged,account:s.account?{
     positionQty:s.account.positionBTC,entryPrice:s.account.entryPrice,
     markPrice:s.account.markPrice,unrealizedUSDT:s.account.btcUnrealizedUSDT,
     leverage:s.account.leverage,marginType:s.account.marginType,
     openOrders:s.account.openOrders,openAlgos:s.account.openAlgos,
     availableUSDT:s.account.availableUSDT
    }:null};
  });
  return {rows,defaultConfig:this.defaultConfig,anyAuto:rows.some(x=>x.armed),armedCount:rows.filter(x=>x.armed).length,
   openPositions:rows.filter(x=>Math.abs(Number(x.account?.positionQty||0))>0).length,
   connected:!!this.btc.api,lastScanAt:this.lastScanAt,
   scanning:this.scanning,busy:this.busy,events:this.events.slice(-15),
   disclaimer:'AUTO khởi động ở trạng thái OFF. Bật từng mã để nhận vị thế và lệnh chờ sau khi Binance xác minh.'};
 }
}
