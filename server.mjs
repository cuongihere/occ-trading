// Unified multi-symbol Futures workbench. Paper Trading and all paper endpoints removed.
import {createServer} from 'node:http';
import {Worker} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {TelegramEntry} from './telegram-entry.mjs';
import {TelegramOCC} from './telegram.mjs';
import {openTests} from './backtest-store.mjs';
import {DatabaseSync} from 'node:sqlite';
import {OCCSignalEngine} from './occ-signal-engine.mjs';
import {BinanceFeed} from './server-feed.mjs';
import {BtcMarketQuote} from './btc-market-quote.mjs';
import {MarketQuoteStream} from './market-quote-stream.mjs';
import {EntryComparisons} from './entry-comparison-service.mjs';
import {readLiveReport} from './binance-live-stats.mjs';
import {buildOCCChartComparison,projectVerifiedChartPosition,readVerifiedChartHistory} from './futures-chart-compare.mjs';
import {BrowserFutures} from './futures-browser-service.mjs';
import {createOCCPnlHistoryPoll} from './futures-live-history.mjs';
import {SquarePublisher} from './square-publisher.mjs';
import {OccSquareScanner} from './occ-square-scanner.mjs';
import {UnifiedPortfolio,validSymbol} from './unified-portfolio.mjs';

const args=new Set(process.argv.slice(2));
if(args.has('--help')){console.log('node server.mjs | BTCUSDT Futures only | DATA_DIR and PORT optional');process.exit(0);}
if(args.size)throw Error('Unknown argument. Paper Trading has been removed.');
const dir=resolve(process.env.DATA_DIR||'./data');mkdirSync(dir,{recursive:true,mode:0o700});
// SQLite is synchronous. Keep an all-time scan off the order and feed event loop,
// and share one scan when multiple dashboard tabs refresh together.
let dashboardPnlRead;
function readDashboardPnl(){
 if(!dashboardPnlRead){
  dashboardPnlRead=new Promise((resolve,reject)=>{
   const worker=new Worker(new URL('./occ-pnl-worker.mjs',import.meta.url),{workerData:dir});
   worker.once('message',resolve);
   worker.once('error',reject);
   worker.once('exit',code=>{if(code!==0)reject(new Error('OCC P&L worker exited with code '+code));});
  }).finally(()=>{dashboardPnlRead=null;});
 }
 return dashboardPnlRead;
}
let testStore;
const historyStore=()=>testStore??=openTests(resolve(dir,'backtests.sqlite'));
const lock=new DatabaseSync(resolve(dir,'runner-lock.sqlite'));
try{lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS lock_owner(id INTEGER);');}
catch{console.error('Another OCC Futures process owns this data directory.');process.exit(1);}
const browserFutures=new BrowserFutures({dataDir:dir});
const entryComparisons=new EntryComparisons(dir);
const quoteStream=new MarketQuoteStream(symbol=>portfolio.marketSnapshot(symbol));
const portfolio=new UnifiedPortfolio({dataDir:dir,btc:browserFutures,entryComparisons,onMarketQuote:symbol=>quoteStream.publish(symbol)});
const telegram=new TelegramOCC({dir,trader:new TelegramEntry(portfolio),configured:s=>!!portfolio.get(s),profile:symbol=>{
 const s=portfolio.get(symbol);
 if(s)return {...s.config,shared:!!(s.inheritDefault&&portfolio.defaultConfig)};
 if(existsSync(resolve(dir,'futures-'+symbol+'-settings.json')))return null;
 return portfolio.defaultConfig?{...portfolio.defaultConfig,shared:true}:null;
}});
const liveSignalEngine=new OCCSignalEngine();
const btcComparison=portfolio.comparisonMarket('BTCUSDT');
const btcMarketQuote=new BtcMarketQuote();
const square=new SquarePublisher({dataDir:dir,fetchKlines:async({symbol='BTCUSDT',filledAt,limit=96})=>{
 if(!/^[A-Z0-9]{2,20}USDT$/.test(symbol))throw Error('Invalid public USD-M chart symbol');
 const params=new URLSearchParams({symbol,interval:'15m',
  endTime:String(Math.floor(Number(filledAt)+60000)),limit:String(Math.min(150,limit))});
 const result=await fetch('https://fapi.binance.com/fapi/v1/klines?'+params,{
  signal:AbortSignal.timeout(12000),cache:'no-store'});
 if(!result.ok)throw Error('Binance chart data HTTP '+result.status);
 const data=await result.json();
 if(!Array.isArray(data)||data.length<24)throw Error('Binance candle history incomplete');
 return data;
}});
// Square is a public-data publisher only; never attach it to the Trade executor.
// Turn off legacy BTC-on-fill publishing while preserving post history and the Square key.
if(square.enabled)square.toggle(false);
const watchlistScanner=new OccSquareScanner({dataDir:dir,publisher:square,scope:'WATCHLIST'});
const allScanner=new OccSquareScanner({dataDir:dir,publisher:square,scope:'ALL',
 excludeSymbols:()=>new Set(watchlistScanner.config.enabled?watchlistScanner.config.symbols:[])});
const instanceId=randomUUID(),lifecycleToken=randomUUID();
let lifecycleState='running';
const activeWork=new Set(),readingBodies=new Set();
function track(task){
 activeWork.add(task);
 const done=()=>activeWork.delete(task);
 task.then(done,done);
 return task;
}
let closing=false,status={state:'starting',message:'Synchronizing Binance Futures'};
function statusEvent(s){
 status=s;if(closing)return;
 quoteStream.publish('BTCUSDT');
 liveSignalEngine.setHealthy(s.state==='live');
 if(s.state!=='live')liveSignalEngine.setRunning(false);
 else if(liveSignalEngine.ready)liveSignalEngine.setRunning(true);
 browserFutures.log('FEED_STATUS',s.state+' · '+s.message);
 btcComparison.notify('status',s.state==='live',feed.now());
 console.log(new Date().toISOString(),s.state,s.message);
}
const feed=new BinanceFeed({
 onStatus:statusEvent,
 onReady(p){
  liveSignalEngine.warmup(p.h4,p.m15,p.now);
  liveSignalEngine.setHealthy(false);liveSignalEngine.setRunning(false);
 },
 onCandle(bar,opts){
  const previousBar=liveSignalEngine.lastCandleTime;
  const signal=liveSignalEngine.onCandle(bar,opts);
  const executionSignal=signal||(browserFutures.config.continuationEnabled?liveSignalEngine.continuationSignal:null);
  if(executionSignal&&opts.live){
   const generation=feed.generation;
   portfolio.handleSignal('BTCUSDT',executionSignal,()=>feed.generation===generation&&feed.healthy(),
    ()=>btcMarketQuote.snapshot({healthy:feed.healthy(),state:feed.state}))
    .catch(e=>console.error('Futures AUTO:',e.message));
  }
  if(liveSignalEngine.lastCandleTime!==previousBar)btcComparison.notify('close',bar,signal,opts.live,opts.observedAt);
 },
 onTrade(t){
  if(btcMarketQuote.updateTrade(t))quoteStream.publish('BTCUSDT');
  if(feed.healthy())btcComparison.notify('trade',t);
 },
 onH4Open:(bar,now)=>btcComparison.notify('open',bar,now),
 onMark(m){if(btcMarketQuote.updateMark(m))quoteStream.publish('BTCUSDT');}
});
portfolio.attachMarket('BTCUSDT',{feed,engine:liveSignalEngine,quote:btcMarketQuote});
const binancePreviewHtml=readFileSync(new URL('./BINANCE_UI_PREVIEW.html',import.meta.url),'utf8');
const comparisonHtml=readFileSync(new URL('./OCC_COMPARE.html',import.meta.url),'utf8');
const tradingViewReferenceHtml=readFileSync(new URL('./OCC_TV_WIDGET.html',import.meta.url),'utf8');
// Public Binance Futures candles; chart endpoints remain GET/read-only.
const compareCandleCache=new Map(),compareCandleTasks=new Map();
const assertConfiguredSymbol=value=>{
 const symbol=String(value||'BTCUSDT').toUpperCase();
 if(!validSymbol(symbol)||!portfolio.get(symbol))throw Error('Coin chưa được thêm vào OCC Workbench');
 return symbol;
};
const DAY=86400000,M15=900000,H4=14400000;
const CHART_DAYS=new Set([1,3,7,14,30]);
export const chartDaysParam=value=>{
 const d=Number(value);
 if(!Number.isSafeInteger(d)||!CHART_DAYS.has(d))
  throw Error('Unsupported chart range. Choose 1, 3, 7, 14 or 30 days.');
 return d;
};
async function getComparisonCandles(days=7,symbol='BTCUSDT'){
 const now=portfolio.feeds.get(symbol)?.now?.()??Date.now(),cacheKey=symbol+':'+days,cache=compareCandleCache.get(cacheKey);
 if(cache&&cache.expiresAt>now)return cache;
 if(compareCandleTasks.has(cacheKey))return compareCandleTasks.get(cacheKey);
 const task=(async()=>{
  const start=Math.floor((now-days*DAY)/M15)*M15;
  const get=async(interval,params)=>{
   const url='https://fapi.binance.com/fapi/v1/klines?'+
    new URLSearchParams({symbol,interval,...params}).toString();
   const response=await fetch(url,{signal:AbortSignal.timeout(12000),cache:'no-store'});
   if(!response.ok)throw Error('Binance candles '+interval+' HTTP '+response.status);
   const data=await response.json();
   if(!Array.isArray(data))throw Error('Binance '+interval+' candles malformed');
   return data;
  };
  const readM15=async()=>{
   const m15=[],ids=new Set();
   let cursor=start;
   for(let page=0;page<6&&cursor<=now;page++){
    const batch=await get('15m',{startTime:String(cursor),endTime:String(now),limit:'1000'});
    if(!batch.length)throw Error('Binance M15 history missing near '+new Date(cursor).toISOString());
    let prev=cursor-M15;
    for(const bar of batch){
     const t=Number(bar?.[0]);
     if(!Number.isSafeInteger(t)||t<cursor||t<=prev||ids.has(t))
      throw Error('Invalid or duplicate Binance M15 kline');
     ids.add(t);m15.push(bar);prev=t;
    }
    cursor=prev+M15;
    if(batch.length<1000)break;
   }
   return m15;
  };
  const [h,m15]=await Promise.all([
   get('4h',{startTime:String(start-12*H4),endTime:String(now),limit:'300'}),
   readM15()
  ]);
  if(h.length<8||m15.length<50)
   throw Error('Not enough Binance M15/H4 history for OCC chart');
  const last=Number(m15.at(-1)?.[0]);
  if(last<now-3*M15)throw Error('Stale Binance M15 chart history');
  // A REST snapshot of a still-open bar must never become an apparent
  // final close simply because the cache is read after the quarter hour.
  const completed=m15.filter(bar=>Number(bar[6])<now);
  const nextClose=(Math.floor(now/M15)+1)*M15;
  const result={h4:h,m15:completed,days,expiresAt:Math.min(now+45000,nextClose)};
  compareCandleCache.set(cacheKey,result);
  return result;
 })();
 compareCandleTasks.set(cacheKey,task);
 try{return await task;}finally{compareCandleTasks.delete(cacheKey);}
}
async function readChartComparison(days=7,symbol='BTCUSDT'){
 const {h4,m15}=await getComparisonCandles(days,symbol),now=portfolio.feeds.get(symbol)?.now?.()??Date.now();
 const session=portfolio.get(symbol);if(!session)throw Error('Unknown chart symbol');
 const saved=readVerifiedChartHistory(session.ledgerPath,now-30*DAY);
 const model=buildOCCChartComparison({h4,m15,
  fills:saved.fills,signalLinks:saved.signalLinks,
  settings:session.config,now,symbol});
 // A second independent, exchange-signed read-only source gives the current
 // real STOP and TP levels. Never plot guessed SL/TP from the saved config
 // as though they were Binance live orders.
 let livePosition=null,liveReadbackError=null;
 if(session.api&&!session.busy){
  try{
   const current=await session.positionAnalysis();
   livePosition=projectVerifiedChartPosition(current);
   if(livePosition&&!livePosition.verified)
    liveReadbackError='Vị thế Binance chưa đối chiếu đủ OCC Algo ID; không vẽ SL/TP chưa xác minh.';
  }catch(e){liveReadbackError='Không đọc được SL/TP hiện tại: '+e.message;}
 }
 if(!portfolio.chartTickSize(symbol)){
  // History can be opened while the socket is still warming up. Metadata is
  // optional so a failed public lookup does not discard valid candle history.
  try{await portfolio.exchangeInfo();}catch{}
 }
 return {...model,tickSize:portfolio.chartTickSize(symbol),livePosition,liveReadbackError};
}
const server=createServer((req,res)=>{
 track(handleRequest(req,res)).catch(error=>{
  console.error('OCC HTTP:',error.message);
  if(!res.headersSent)res.writeHead(500);
  res.end();
 });
});
async function handleRequest(req,res){
 const host=req.headers.host||'';if(![`127.0.0.1:${port}`,`localhost:${port}`].includes(host)){res.writeHead(403);return res.end('Local host required');}
 if(req.method==='GET'&&req.url.split('?')[0]==='/api/app/status'){
  if((req.headers.origin&&req.headers.origin!==`http://${host}`)||req.headers['sec-fetch-site']==='cross-site'){
   res.writeHead(403);return res.end('Local origin required');
  }
  res.writeHead(200,{'Content-Type':'application/json;charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  return res.end(JSON.stringify({app:'occ-futures',instanceId,state:lifecycleState,token:lifecycleToken}));
 }
 if(closing){
  res.writeHead(409,{'Content-Type':'application/json','Connection':'close','Cache-Control':'no-store'});
  return res.end(JSON.stringify({error:'Server OCC đang dừng hoặc khởi động lại.',instanceId,state:lifecycleState}));
 }
 if(req.method==='POST'&&req.url.startsWith('/control/')){
  res.setHeader('Content-Type','application/json');
  if(req.headers.origin!==`http://${host}`||req.headers['x-occ-local']!=='1'){res.writeHead(403);return res.end(JSON.stringify({error:'Local origin required'}));}
  try{
   let body='';
   readingBodies.add(req);
   try{for await(const chunk of req){body+=chunk;if(body.length>(req.url==='/control/backtests'?80000:4096))throw Error('Request too large');}}
   finally{readingBodies.delete(req);}
   if(closing){res.writeHead(409);return res.end(JSON.stringify({error:'Server OCC đang dừng.'}));}
   const p=JSON.parse(body||'{}');
   if(req.url==='/control/telegram')return res.end(JSON.stringify(await telegram.control(p)));
   if(req.url==='/control/backtests')return res.end(JSON.stringify(historyStore().update(p)));
   if(req.url==='/control/app/restart'||req.url==='/control/app/stop'){
    if(req.headers['x-occ-lifecycle']!==lifecycleToken){
     res.writeHead(403);return res.end(JSON.stringify({error:'Phiên điều khiển đã thay đổi. Tải lại ứng dụng.'}));
    }
    const state=req.url.endsWith('/restart')?'restarting':'stopping';
    const acknowledged=new Promise(resolve=>{res.once('finish',resolve);res.once('close',resolve);});
    res.writeHead(202,{'Cache-Control':'no-store','Connection':'close'});
    res.end(JSON.stringify({app:'occ-futures',instanceId,state}));
    shutdown(state,0,acknowledged);
    return;
   }
   if(req.url==='/control/unified/default-config'){
    return res.end(JSON.stringify({ok:true,result:portfolio.saveDefault(p.config,p.expected)}));
   }
   if(req.url.startsWith('/control/unified/')){
    const action=req.url.slice('/control/unified/'.length);
    const symbol=action==='add'?String(p.symbol||'').trim().toUpperCase():
     ['on-all','off-all'].includes(action)?'BTCUSDT':assertConfiguredSymbol(p.symbol);
    let result;
    if(action==='add')result=await portfolio.add(symbol);
    else if(action==='remove')result=await portfolio.remove(symbol);
    else if(action==='select')result=portfolio.select(symbol,p.enabled);
    else if(action==='backtest-config'){
     if(p.symbol!==symbol)throw Error('Cần mã chính xác từ Backtest');
     const price=symbol==='BTCUSDT'?btcMarketQuote.snapshot({healthy:feed.healthy(),state:feed.state}).lastPrice:null;
     result=portfolio.applyBacktest(symbol,p,price);
    }
    else if(action==='use-default'){
     if(p.symbol!==symbol)throw Error('Thiếu mã cần áp dụng mặc định');
     result=portfolio.useDefault(symbol,p.expected);
    }
    else if(action==='config')result=portfolio.configure(symbol,p.config);
    else if(action==='on'){
     const price=symbol==='BTCUSDT'?
      btcMarketQuote.snapshot({healthy:feed.healthy(),state:feed.state}).lastPrice:null;
     result=await portfolio.enable(symbol,p.confirmation,price);
    }
    else if(action==='off')result=await portfolio.disable(symbol);
    else if(action==='on-all'){
     const btcPrice=btcMarketQuote.snapshot({healthy:feed.healthy(),state:feed.state}).lastPrice;
     result=await portfolio.enableSelected(p.confirmation,btcPrice);
    }
    else if(action==='off-all')result=await portfolio.disableAll();
    else if(action==='leverage')result=await portfolio.get(symbol).applyExchangeLeverage({
     requestedLeverage:p.requestedLeverage,confirmation:'SYNC_'+symbol+'_LEVERAGE'
    });
    else if(action==='reconcile')result=await portfolio.get(symbol).checkBinanceAndReconcile();
    else if(action==='history-refresh')result=await portfolio.get(symbol).refreshRealHistory({force:true});
    else if(action==='manual-exit')result=await portfolio.get(symbol).manualMarketExit(p);
    else if(action==='protection-repair')result=await portfolio.get(symbol).repairMissingProtection(p);
    else throw Error('Unknown unified action');
    return res.end(JSON.stringify({ok:true,result}));
   }
   else if(req.url==='/control/live/connect'){
    // Credentials are not logged, journaled, cached or stored in the browser.
    await browserFutures.connect({apiKey:p.apiKey,apiSecret:p.apiSecret,environment:'production',remember:p.remember!==false});
    await connectPeersAndReconcile();
   }
   else if(req.url==='/control/live/validate'){
    const quote=btcMarketQuote.snapshot({healthy:feed.healthy(),state:feed.state});
    return res.end(JSON.stringify(browserFutures.sizingPreview(p,quote.lastPrice)));
   }
   else if(req.url==='/control/live/config'){
    const quote=btcMarketQuote.snapshot({healthy:feed.healthy(),state:feed.state});
    const preview=browserFutures.sizingPreview(p,quote.lastPrice);
    if(preview.status==='invalid')throw Error(preview.message);
    browserFutures.saveConfig(p);
   }
   else if(req.url==='/control/live/reverse-mode'){
    browserFutures.setReverseOnSignal(p.enabled);
   }
   else if(req.url==='/control/live/leverage'){
    await browserFutures.applyExchangeLeverage(p);
   }
   else if(req.url==='/control/live/on'){
    const quote=btcMarketQuote.snapshot({healthy:feed.healthy(),state:feed.state});
    await portfolio.enable('BTCUSDT',p.acceptance,quote.lastPrice);
   }
   else if(req.url==='/control/live/off'){
    browserFutures.disarm();
    if(browserFutures.pendingLimit)await browserFutures.cancelOpenLimit();
   }
   else if(req.url==='/control/live/limit-cancel'){
    browserFutures.disarm();
    if(!browserFutures.pendingLimit)throw Error('Không có LIMIT OCC đang chờ');
    await browserFutures.cancelOpenLimit();
   }
   else if(req.url==='/control/live/manual-exit'){
    return res.end(JSON.stringify(await browserFutures.manualMarketExit(p)));
   }
   else if(req.url==='/control/live/reconcile'){await browserFutures.checkBinanceAndReconcile();}
   else if(req.url==='/control/live/protection-repair'){
    return res.end(JSON.stringify(await browserFutures.repairMissingProtection(p)));
   }
   else if(req.url==='/control/live/history-refresh'){await browserFutures.refreshRealHistory({force:true});}
   else if(req.url==='/control/live/disconnect'){
    await portfolio.detach();browserFutures.close();
   }
   else if(req.url==='/control/live/forget'){
    await portfolio.detach();browserFutures.forgetSavedCredentials();
   }
   else if(req.url==='/control/live/square/key'){square.connect(p.key);}
   else if(req.url==='/control/live/square/btc-limit'){square.setBtcLimit(p.maxDailyPosts);}
   else if(req.url==='/control/live/square/watchlist/config'){
    const before=watchlistScanner.config.enabled,oldList=JSON.stringify(watchlistScanner.config.symbols);
    const result=watchlistScanner.configure(p);
    allScanner.universeAt=0; // List 1 has priority; avoid cross-group duplicate posts.
    if(result.config.enabled&&(!before||oldList!==JSON.stringify(result.config.symbols)))watchlistScanner.tick({force:true})
     .catch(e=>console.error('Square List 1 Scanner:',e.message));
    return res.end(JSON.stringify(result));
   }
   else if(req.url==='/control/live/square/all/config'){
    const before=allScanner.config.enabled;
    const result=allScanner.configure(p);
    if(!before&&result.config.enabled)allScanner.tick({force:true})
     .catch(e=>console.error('Square ALL Scanner:',e.message));
    return res.end(JSON.stringify(result));
   }
   else if(req.url==='/control/live/square/on'){
    if(p.enabled!==false)throw Error('Đăng theo lệnh Trade đã ngừng; dùng danh sách trong tab Binance Square');
    square.toggle(false);
   }
   else if(req.url==='/control/live/square/forget'){
    square.forget();watchlistScanner.configure({enabled:false});allScanner.configure({enabled:false});
   }
   else throw Error('Unknown action');res.end(JSON.stringify({ok:true}));
  }catch(e){res.writeHead(400);res.end(JSON.stringify({error:e.message}));}return;
 }
 if(req.method!=='GET'){res.writeHead(405);return res.end('Read-only');}
 if(req.headers.origin&&!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.origin)){res.writeHead(403);return res.end('Local read-only access only');}
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
 if(req.url==='/'){res.writeHead(302,{Location:'/binance'});return res.end();}
 if(req.url==='/telegram'){
  res.setHeader('Content-Type','text/html;charset=utf-8');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
  return res.end(readFileSync(new URL('./telegram.html',import.meta.url)));
 }
 if(req.url==='/api/telegram'){
  res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(telegram.status()));
 }
 if(req.url==='/api/backtests'){
  res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(historyStore().list()));
 }
 if(req.url==='/backtest'||['backtest-sideway','backtest-scan','backtest-cache','backtest-ui','backtest-worker','backtest','occ-signal-engine','occ-continuation','futures-sizing'].some(name=>req.url==='/bt/'+name+'.mjs')){
  const html=req.url==='/backtest';
  res.setHeader('Content-Type',html?'text/html;charset=utf-8':'text/javascript;charset=utf-8');
  res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'unsafe-inline'; connect-src 'self' https://fapi.binance.com");
  return res.end(readFileSync(new URL('./'+(html?'backtest.html':req.url.slice(4)),import.meta.url)));
 }
 if(req.url==='/binance'){res.setHeader('Content-Type','text/html;charset=utf-8');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'");return res.end(binancePreviewHtml);}
 if(req.url.startsWith('/occ-compare')){
  res.setHeader('Content-Type','text/html;charset=utf-8');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; object-src 'none'");
  return res.end(comparisonHtml);
 }
 if(req.url==='/occ-tradingview-widget'){
  res.setHeader('Content-Type','text/html;charset=utf-8');
  // Load the official widget only inside a sandboxed, opaque-origin iframe.
  // No access to parent DOM or OCC trade APIs/credentials.
  res.setHeader('Content-Security-Policy',
   "default-src 'none'; script-src https://s3.tradingview.com; style-src 'unsafe-inline'; "+
   "img-src https: data:; font-src https: data:; frame-src https:; connect-src https: wss:; object-src 'none'");
  return res.end(tradingViewReferenceHtml);
 }
 if(req.method==='GET'&&new URL(req.url,'http://localhost').pathname==='/api/bot-activity'){
  res.setHeader('Content-Type','application/json;charset=utf-8');res.setHeader('Cache-Control','no-store');
  try{
   const u=new URL(req.url,'http://localhost'),symbol=u.searchParams.get('symbol')||'ALL';
   if(symbol!=='ALL'&&!validSymbol(symbol))throw Error('Mã không hợp lệ');
   const file=resolve(dir,'bot-activity.jsonl'),events=[];
   for(const path of [file+'.previous',file]){
    let raw;try{raw=readFileSync(path,'utf8');}catch(e){if(e.code==='ENOENT')continue;throw e;}
    for(const line of raw.split('\n')){if(!line)continue;try{const event=JSON.parse(line);if(symbol==='ALL'||event.symbol===symbol)events.push(event);}catch{}}
   }
   const warnings=[...portfolio.sessions()].filter(([,s])=>s.auditWriteError).map(([symbol,s])=>symbol+': '+s.auditWriteError);
   return res.end(JSON.stringify({events:events.slice(-500).reverse(),warnings}));
  }catch(e){res.writeHead(500);return res.end(JSON.stringify({error:e.message}));}
 }
 if(req.url==='/api/occ-pnl'){
  res.setHeader('Content-Type','application/json;charset=utf-8');
  try{return res.end(JSON.stringify(await readDashboardPnl()));}
  catch(error){
   console.error('OCC P&L:',error.message);
   res.writeHead(503);return res.end(JSON.stringify({error:'Chưa đọc được đầy đủ lịch sử khớp lệnh OCC.'}));
  }
 }
 if(new URL(req.url,'http://localhost').pathname==='/api/entry-comparison'){
  res.setHeader('Content-Type','application/json;charset=utf-8');
  const params=new URL(req.url,'http://localhost').searchParams;
  const symbol=params.get('symbol')??'ALL',days=Number(params.get('days')??'1'),page=Number(params.get('page')??'1');
  if((symbol!=='ALL'&&!validSymbol(symbol))||!CHART_DAYS.has(days)||!Number.isSafeInteger(page)||page<1){
   res.writeHead(400);return res.end(JSON.stringify({error:'Bộ lọc mã, thời gian hoặc số trang không hợp lệ.'}));
  }
  try{
   const result=await entryComparisons.read({symbol,days,page});
   const watched=[...portfolio.sessions().keys()];
   result.symbols=[...new Set([...watched,...result.symbols])].sort();
   result.liveSymbols=watched.filter(s=>portfolio.marketStatus(s).ready);
   return res.end(JSON.stringify(result));
  }catch(error){
   console.error('OCC entry comparison:',error.message);
   res.writeHead(503);return res.end(JSON.stringify({error:'Chưa đọc được dữ liệu so sánh vào lệnh.'}));
  }
 }
 if(new URL(req.url,'http://localhost').pathname==='/api/unified/status'){
  res.setHeader('Content-Type','application/json;charset=utf-8');
  return res.end(JSON.stringify({...portfolio.status(),telegramSelection:telegram.selection}));
 }
 if(new URL(req.url,'http://localhost').pathname.startsWith('/api/unified/')){
  res.setHeader('Content-Type','application/json;charset=utf-8');
  try{
   const u=new URL(req.url,'http://localhost'),symbol=assertConfiguredSymbol(u.searchParams.get('symbol'));
   const session=portfolio.get(symbol);
   if(u.pathname==='/api/unified/position')return res.end(JSON.stringify(await session.positionAnalysis()));
   if(u.pathname==='/api/unified/report'){
    if(symbol!=='BTCUSDT'&&session.api)await session.refreshRealHistory();
    return res.end(JSON.stringify({symbol,...readLiveReport(session.ledgerPath,{symbol})}));
   }
   if(u.pathname==='/api/unified/second-candles'){
    const since=u.searchParams.get('since')??'0';
    if(!/^\d{1,12}$/.test(since))throw Error('since phải là thời gian Unix tính bằng giây.');
    return res.end(JSON.stringify(portfolio.secondCandleSnapshot(symbol,Number(since))));
   }
   if(u.pathname==='/api/unified/chart-live')return res.end(JSON.stringify(portfolio.chartLiveSnapshot(symbol)));
   if(u.pathname==='/api/unified/quote-stream')return quoteStream.subscribe(symbol,res);
   if(u.pathname==='/api/unified/quote')return res.end(JSON.stringify(portfolio.marketSnapshot(symbol)));
   if(u.pathname==='/api/unified/sizing')return res.end(JSON.stringify(
    session.sizingPreview(session.config,await portfolio.quote(symbol))));
   throw Error('Unknown unified API');
  }catch(e){res.writeHead(409);return res.end(JSON.stringify({error:e.message}));}
 }
 if(new URL(req.url,'http://localhost').pathname==='/api/binance/occ-chart-compare'){
  res.setHeader('Content-Type','application/json;charset=utf-8');
  try{
   const range=new URL(req.url,'http://localhost').searchParams.get('days')||'7';
   const sym=assertConfiguredSymbol(new URL(req.url,'http://localhost').searchParams.get('symbol'));
   return res.end(JSON.stringify(await readChartComparison(chartDaysParam(range),sym)));
  }catch(e){res.writeHead(503);return res.end(JSON.stringify({error:'Chart chỉ đọc: '+e.message}));}
 }
 if(req.url==='/api/binance/market'){res.setHeader('Content-Type','application/json;charset=utf-8');return res.end(JSON.stringify(btcMarketQuote.snapshot({healthy:feed.healthy(),state:feed.state})));}
if(req.url==='/api/binance/live-status'){res.setHeader('Content-Type','application/json;charset=utf-8');return res.end(JSON.stringify({...browserFutures.snapshot(),marketHealthy:feed.healthy(),marketState:feed.state}));}
 if(req.url==='/api/binance/protection-repair-preview'){
  res.setHeader('Content-Type','application/json;charset=utf-8');
  try{return res.end(JSON.stringify(await browserFutures.inspectProtectionRepair()));}
  catch(e){res.writeHead(409);return res.end(JSON.stringify({status:'blocked',message:e.message}));}
 }
 if(req.url==='/api/binance/position-analysis'){
  res.setHeader('Content-Type','application/json;charset=utf-8');
  try{
   const quote=btcMarketQuote.snapshot({healthy:feed.healthy(),state:feed.state});
   return res.end(JSON.stringify(await browserFutures.positionAnalysis({
    referencePrice:quote.live===true?quote.lastPrice:null
   })));
  }
  catch(e){res.writeHead(503);return res.end(JSON.stringify({status:'unavailable',message:e.message}));}
 }
 if(req.url==='/api/binance/live-report'){res.setHeader('Content-Type','application/json;charset=utf-8');return res.end(JSON.stringify(readLiveReport(resolve(dir,'binance-live-stats.sqlite'))));}
 if(req.url==='/api/square/status'){
  res.setHeader('Content-Type','application/json;charset=utf-8');
  return res.end(JSON.stringify(square.status()));
 }
 if(req.url==='/api/square/scanners'){
  res.setHeader('Content-Type','application/json;charset=utf-8');
  return res.end(JSON.stringify({watchlist:watchlistScanner.status(),all:allScanner.status()}));
 }
 if(req.url==='/api/square/latest-chart.png'||req.url==='/api/square/latest-signal-chart.png'){
  const image=square.latestImage({signal:req.url==='/api/square/latest-signal-chart.png'});
  if(!image){res.writeHead(404);return res.end('No Binance Square chart has been prepared');}
  res.setHeader('Content-Type','image/png');return res.end(image);
 }
 res.writeHead(404);res.end('Not found');
}
server.on('error',error=>{console.error(error.message);shutdown('stopping',1);});
const port=Number(process.env.PORT||8080);if(!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid PORT');
const timers=[];
function periodically(label,ms,run){
 const timer=setInterval(()=>{
  if(!closing)track(run()).catch(e=>console.error(label+':',e.message));
 },ms);
 timer.unref();timers.push(timer);
}
periodically('LIMIT monitor',2500,()=>portfolio.pollLimits());
periodically('Futures account refresh',25000,()=>browserFutures.refreshAccountOverview());
periodically('Unified OCC monitor',15000,()=>portfolio.monitor());
periodically('OCC auto reconciliation',15*60*1000,()=>portfolio.reconcileAll());
periodically('Telegram OCC',500,()=>telegram.tick());
periodically('Square List 1 Scanner',60000,()=>watchlistScanner.tick());
periodically('Square ALL Scanner',60000,()=>allScanner.tick());
periodically('Binance OCC history',60000,()=>browserFutures.refreshRealHistory());
const pollPnlHistory=createOCCPnlHistoryPoll(portfolio);
periodically('OCC P&L history',15000,pollPnlHistory);
async function connectPeersAndReconcile(){
 const reconcile=session=>{
  const api=session.api;
  return portfolio.serial(()=>{
   if(!closing&&api&&session.api===api&&portfolio.get(session.symbol)===session)
    return portfolio.reconcileSession(session,'Kết nối Binance');
  });
 };
 await reconcile(browserFutures);
 try{await portfolio.connectPeers(reconcile);}
 finally{
  if(!closing)track(browserFutures.refreshRealHistory({force:true})).catch(e=>console.error('Binance OCC history:',e.message));
 }
}
server.listen(port,'127.0.0.1',()=>{
 console.log('BTCUSDT Futures http://127.0.0.1:'+port+'/binance; AUTO OFF by default');
 track(browserFutures.restoreSavedConnection().then(()=>{if(!closing&&browserFutures.api)return connectPeersAndReconcile();}))
  .catch(e=>console.error('Saved Binance credentials/unified peers:',e.message));
 feed.connect();
 portfolio.startFeeds();
});

async function finishShutdown(state,acknowledged){
 for(const timer of timers)clearInterval(timer);
 portfolio.reconciliationStopped=true;
 // Fence queued signals and stop new monitoring runs. A dispatched entry must
 // finish its protection/checkpoint before disconnecting its signed session.
 portfolio.stopFeeds();quoteStream.close();
 telegram.reset();
 watchlistScanner.stop();allScanner.stop();
 for(const request of readingBodies)if(!request.complete)request.destroy();
 await Promise.allSettled([...activeWork,portfolio.lock,watchlistScanner.running,allScanner.running]);
 // Signal and scanner work can schedule publication after their HTTP call.
 await square.publishQueue;
 await acknowledged;
 const httpClosed=new Promise(resolve=>server.close(resolve));
 server.closeAllConnections();
 await httpClosed;
 // Transport.close only forgets in-memory credentials. In particular, do not
 // call disableAll/disconnect: a resting LIMIT can require a signed cancel.
 for(const session of portfolio.sessions().values())session.api?.close();
 await entryComparisons.close();
 lock.close();
 if(state==='restarting'&&process.env.OCC_SUPERVISED!=='1'){
  // The portable launcher handles its own children. With plain `node server.mjs`
  // hand off only after this listener and the exclusive data lock have closed.
  const replacement=spawn(process.execPath,[...process.execArgv,fileURLToPath(import.meta.url)],{
   cwd:process.cwd(),env:process.env,detached:true,windowsHide:true,stdio:'ignore'
  });
  await new Promise((resolve,reject)=>{replacement.once('spawn',resolve);replacement.once('error',reject);});
  replacement.unref();
 }
}
function shutdown(state='stopping',code=0,acknowledged=Promise.resolve()){
 if(closing)return;
 closing=true;lifecycleState=state;
 finishShutdown(state,acknowledged).then(()=>{
  process.exit(state==='restarting'&&process.env.OCC_SUPERVISED==='1'?75:code);
 }).catch(error=>{console.error('OCC shutdown:',error.message);process.exit(1);});
}
process.on('SIGINT',()=>shutdown());process.on('SIGTERM',()=>shutdown());
