import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {defaultLiveConfig} from '../futures-sizing.mjs';
const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
test('Futures-only Windows app serves Binance as its only dashboard',()=>{
 const server=read('server.mjs'),html=read('BINANCE_UI_PREVIEW.html');
 assert.match(server,/BINANCE_UI_PREVIEW\.html/);
 assert.match(server,/req\.url==='\/binance'/);
 assert.match(server,/Location:'\/binance'/);
 assert.doesNotMatch(html,/href="\/" class="link">Paper/);
 assert.doesNotMatch(server,/dashboard\.html|\/control\/start|\/control\/pause/);
});
test('Real Binance single-screen UI shows account balance and position without price preview',()=>{
 const html=read('BINANCE_UI_PREVIEW.html');
 for(const id of ['enabled','apiKey','apiSecret','rememberApi','credentialEditor','wallet','available','equity',
    'unrealized','btcPosition','marginUSDT','leverage','side','sl','mode','tp1','tp2','tp3','q1','q2','q3','save',
    'realNet','realHistory','realCurve','apiConnect','apiForget','apiDisconnect','apiReconcile','applyLeverage','leverageMismatch','sizingAlert'])
  assert.ok(html.includes('id="'+id+'"'),'Missing '+id);
 assert.doesNotMatch(html,/id="preview"|id="notional"|id="sizingFormula"|id="entry"/);
 assert.match(html,/height:100dvh/);
 assert.match(html,/Lưu API mã hóa trên Windows/);
 assert.doesNotMatch(html,/Binance Demo|tiền thử/);
});
test('Credentials are submitted only to loopback backend, not localStorage',()=>{
 const html=read('BINANCE_UI_PREVIEW.html');
 assert.match(html,/type="password"/);
 assert.match(html,/request\('connect',\{apiKey:key,apiSecret:secret,environment:'production',remember\}\)/);
 assert.doesNotMatch(html,/localStorage/);
 assert.match(html,/request\('on',\{acceptance\}\)/);
 assert.match(html,/CHAP NHAN BTC FUTURES/);
 const js=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
 assert.ok(js);assert.doesNotThrow(()=>new Function(js));
});
test('Portable Windows includes credential vault and consolidated dashboard',()=>{
 const build=read('BUILD_PORTABLE.ps1');
 assert.match(build,/'BINANCE_UI_PREVIEW\.html'/);
 assert.match(build,/'futures-credential-vault\.mjs'/);
});

test('Actual leverage differs from bot config until explicit exchange-sync action',()=>{
 const html=read('BINANCE_UI_PREVIEW.html');
 assert.match(html,/Đòn bẩy Binance/);
 assert.match(html,/Bot '\+desiredLeverage\+'x · Chưa đồng bộ/);
 assert.match(html,/request\('leverage',\{requestedLeverage,confirmation:'SYNC_BTCUSDT_LEVERAGE'\}\)/);
 assert.match(html,/leverageMismatch/);
 assert.match(html,/ÁP DỤNG/);
});

test('Binance Futures Last and Mark use the selected symbol stream independently of the account API',()=>{
 const html=read('BINANCE_UI_PREVIEW.html'),server=read('server.mjs');
 for(const id of ['btcMarketTicker','btcLastPrice','btcMarketMark','btcLastState','btcPriceTime'])
  assert.match(html,new RegExp('id="'+id+'"'));
 assert.match(html,/BTCUSDT · LAST/);
 assert.match(html,/new EventSource\('\/api\/unified\/quote-stream\?symbol='/);
 assert.doesNotMatch(html,/fetch\('\/api\/binance\/market'|get\('\/api\/unified\/quote\?/);
 assert.match(html,/MẤT LUỒNG GIÁ/);
 assert.match(server,/btcMarketQuote\.updateTrade\(t\)/);
 assert.match(server,/btcMarketQuote\.updateMark\(m\)/);
 assert.match(server,/req\.url==='\/api\/binance\/market'/);
});
test('Portable package contains BTC price market quote module',()=>{
 assert.match(read('BUILD_PORTABLE.ps1'),/'btc-market-quote\.mjs'/);
});

test('Live BTCUSDT quote occupies API panel space, not the top header',()=>{
 const html=read('BINANCE_UI_PREVIEW.html');
 const header=html.slice(html.indexOf('<header class="topbar">'),html.indexOf('</header>'));
 const account=html.slice(html.indexOf('<div class="panel apiPanel">'),html.indexOf('<h2>Cấu hình Auto'));
 assert.doesNotMatch(header,/btcMarketTicker|btcLastPrice/);
 assert.match(account,/id="btcMarketTicker"/);
 assert.match(account,/id="btcLastPrice"/);
 assert.match(account,/id="btcMarketMark"/);
 assert.match(html,/\.apiPanel\{display:flex;flex-direction:column\}/);
 assert.match(html,/font-size:clamp\(35px,3\.5vw,58px\)/);
 assert.match(html,/color:#ffd66b/);
 assert.match(html,/#btcMarketMark\{font-weight:800;color:#68dafa\}/);
});

test('Auto remains selected through Binance feed interruption and only OFF or exit disarms',()=>{
 const server=read('server.mjs'),html=read('BINANCE_UI_PREVIEW.html'),portfolio=read('unified-portfolio.mjs');
 assert.doesNotMatch(server,/s\.state!=='live'&&browserFutures\.armed\)browserFutures\.disarm\(\)/);
 const candleHandler=server.slice(server.indexOf('onCandle(bar,opts)'),server.indexOf('onStatus('));
 assert.match(candleHandler,/if\(executionSignal&&opts\.live\)/);
 assert.match(candleHandler,/const generation=feed\.generation/);
 assert.match(candleHandler,/portfolio\.handleSignal\('BTCUSDT',executionSignal,\(\)=>feed\.generation===generation&&feed\.healthy\(\),/);
 const dispatch=portfolio.slice(portfolio.indexOf('async handleSignal('),portfolio.indexOf('runMaintenance('));
 assert.match(dispatch,/!armedAtDetection\|\|!s\.armed\?'AUTO OFF'/);
 assert.match(dispatch,/!isHealthy\(\)\?'Feed không khỏe'/);
 assert.doesNotMatch(dispatch,/\.disarm\(/);
 assert.match(server,/marketHealthy:feed\.healthy\(\)/);
 assert.match(server,/\/control\/live\/off'\)\{/);
 assert.match(server,/browserFutures\.disarm\(\)/);
 assert.match(server,/browserFutures\.cancelOpenLimit\(\)/);
 assert.match(html,/AUTO ON · CHỜ GIÁ/);
 assert.match(html,/AUTO ON · KHÓA AN TOÀN/);
 assert.match(read('futures-browser-service.mjs'),/sizing.status!=='valid'/);
});

test('live margin/TP editing validates immediately and server checks before save and Auto ON',()=>{
 const html=read('BINANCE_UI_PREVIEW.html'),server=read('server.mjs');
 assert.match(html,/scheduleSizingValidation\(\)/);
 assert.match(html,/request\('validate',settings\)/);
 assert.match(read('futures-browser-service.mjs'),/this.sizingPreview\(this.config,marketPrice\)/);
 assert.match(server,/control\/live\/validate/);
 assert.match(server,/preview.status==='invalid'/);
 assert.match(server,/portfolio.enable\('BTCUSDT',p.acceptance,quote.lastPrice\)/);
 const js=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
 assert.ok(js);assert.doesNotThrow(()=>new Function(js));
});

test('Binance status shows only four compact SL/TP projections, without separate risk tables',()=>{
 const html=read('BINANCE_UI_PREVIEW.html'),server=read('server.mjs');
 const service=read('futures-browser-service.mjs'),build=read('BUILD_PORTABLE.ps1');
 const top=html.indexOf('<section class="topgrid">'),history=html.indexOf('<section class="below">');
 assert.ok(top>=0&&history>top);
 const main=html.slice(top,history);
 for(const id of ['entryPrice','markPrice','liqPrice','btcPnl','botState','riskHeadline',
  'riskUpdated','riskSummary','riskAlerts','positionAnalysis','compactSubtitle','compactNote',
  'compactSLshare','compactTP1share','compactTP2share','compactTP3share',
  'compactSLprice','compactTP1price','compactTP2price','compactTP3price',
  'compactSLpnl','compactTP1pnl','compactTP2pnl','compactTP3pnl',
  'compactSLmeta','compactTP1meta','compactTP2meta','compactTP3meta','compactUnverified','slTpRefresh'])
  assert.match(main,new RegExp('id="'+id+'"'),'Missing compact position element: '+id);
 assert.equal((main.match(/class="compactRow"/g)||[]).length,4);
 assert.doesNotMatch(html,/<section class="riskDashboard"/);
 assert.doesNotMatch(html,/<div class="panel riskLevelsPanel"|<div class="panel riskScenariosPanel"/);
 assert.doesNotMatch(html,/id="riskLevels"|id="riskScenarios"/);
 assert.match(html,/function showPositionAnalysis\(data\)/);
 assert.match(html,/\$\('positionAnalysis'\)\.hidden=!positionOpen/);
 assert.match(html,/\.compactRow\[hidden\]\{display:none!important\}/);
 assert.match(html,/x\.active&&x\.confirmed/);
 assert.match(html,/\['BOT_ĐANG_QUẢN_LÝ','KHỚP_CHECKPOINT'\]\.includes\(x\.origin\)/);
 assert.match(html,/x\.clientId\?\.endsWith\('-'\+role\)/);
 assert.match(html,/Binance xác minh/);
 assert.match(html,/Algo #/);
 assert.match(html,/Chưa xác minh|CHƯA XÁC MINH/);
 assert.match(html,/\$\('slTpRefresh'\)\.onclick=async/);
 assert.match(html,/row\.hidden=false/);
 assert.match(html,/không phải lợi nhuận Binance/);
 assert.match(html,/Lệnh Algo trên Binance chưa xác minh thuộc OCC/);
 assert.doesNotMatch(html,/plan\.basis==='illustration'/);
 assert.match(html,/setInterval\(refreshPositionAnalysis,12000\)/);
 assert.match(html,/fetch\('\/api\/binance\/position-analysis'/);
 assert.match(server,/req\.url==='\/api\/binance\/position-analysis'/);
 assert.match(server,/referencePrice:quote\.live===true\?quote\.lastPrice:null/);
 assert.match(service,/projectCompactSLTP/);
 assert.match(build,/'futures-compact-pnl\.mjs'/);
 assert.doesNotMatch(html,/innerHTML\s*=/);
 assert.match(html,/id="incomeAuditSummary"/);
 assert.match(html,/t\.netBinanceUSDT===null/);
 assert.match(html,/s\.binanceAuditedClosed/);
 assert.match(html,/nhóm (OCC )?chưa ghép đủ fill/);
 assert.match(read('futures-transport.mjs'),/'\/fapi\/v1\/income'/);
 const js=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
 assert.ok(js);assert.doesNotThrow(()=>new Function(js));
});
test('reconnect recovery keeps manual check clickable with DPAPI key even after saved API reconnect fails',()=>{
 const html=read('BINANCE_UI_PREVIEW.html'),server=read('server.mjs');
 const svc=read('futures-browser-service.mjs');
 assert.match(html,/id="apiReconcile"/);
 assert.match(html,/Kiểm tra \/ mở khóa/);
 assert.match(server,/action==='reconcile'\)result=await portfolio\.get\(symbol\)\.checkBinanceAndReconcile\(\)/);
 assert.match(html,/API LỖI · THỬ LẠI/);
 assert.match(html,/recoveryStatus==='recovered'/);
 assert.match(server,/await browserFutures\.checkBinanceAndReconcile\(\)/);
 assert.match(svc,/async reconcileClosedAfterReconnect\(\)/);
 assert.match(svc,/async checkBinanceAndReconcile\(\)/);
 assert.match(svc,/await this\.reconcileFlat\(\{internalLock:true\}\)/);
 const js=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
 assert.ok(js);assert.doesNotThrow(()=>new Function(js));
});

async function dashboardHarness({occPnl,browserGlobals={}}={}){
 const page=read('BINANCE_UI_PREVIEW.html');
 function element(){return {children:[],dataset:{},style:{},textContent:'',checked:false,
  get value(){return this._value??'';},set value(v){this._value=String(v);},
  closest(){return this;},showModal(){this.open=true;},close(){this.open=false;},
  classList:{add(){},remove(){},toggle(){},contains(){return false;}},
  replaceChildren(){this.children=[];},append(...nodes){this.children.push(...nodes);},
  addEventListener(){},setAttribute(){},click(){if(!this.disabled)return this.onclick?.();}};}
 const nodes=new Map([...page.matchAll(/\bid="([\w-]+)"/g)].map(([,id])=>[id,element()]));
 const el=id=>nodes.get(id),document={getElementById:el,createElement:element,body:element(),addEventListener(){}};
 const symbols=['BTCUSDT','XAUUSDT','NEARUSDT'];
 const rows=symbols.map(symbol=>({symbol,connected:true,armed:false,busy:false,halted:symbol==='XAUUSDT',
  error:symbol==='XAUUSDT'?'Phải kiểm tra XAU':null,market:{ready:true},account:{positionQty:0,openOrders:0,openAlgos:0}}));
 const verified=symbol=>({symbol,connected:true,armed:false,halted:false,recoveryStatus:'recovered',lastRecoveryCheck:123456789,
  account:{positionBTC:0,openOrders:0,openAlgos:0}});
 const btc={...verified('BTCUSDT'),credentialSaved:true};
 const positions={};
 const requests=[],confirmations=[],timers=[],alerts=[];
 const operator={confirm:true,answer:''};
 const response=(body,ok=true)=>({ok,json:async()=>structuredClone(body)});
 const fetch=async(path,options)=>{
  if(path==='/api/occ-pnl'&&occPnl)return occPnl();
  if(path==='/api/binance/live-status')return response(btc);
  if(path==='/api/unified/status')return response({rows});
  if(path==='/api/binance/position-analysis'||path.startsWith('/api/unified/position?')){
   const symbol=new URL(path,'http://localhost').searchParams.get('symbol')||'BTCUSDT';
   return response(positions[symbol]||{status:'flat',warnings:[]});
  }
  if(options?.method==='POST')return new Promise(resolve=>{
   requests.push({path,data:JSON.parse(options.body),resolve:(body,ok)=>resolve(response(body,ok))});
  });
  return new Promise(()=>{}); // unrelated dashboard data never reaches the network
 };
 runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)[1],{document,fetch,
  setInterval(fn,ms){timers.push({fn,ms});},setTimeout(){},clearTimeout(){},...browserGlobals,
  confirm:message=>{confirmations.push(message);return operator.confirm;},prompt:()=>operator.answer,alert:message=>alerts.push(message)});
 const tick=()=>new Promise(done=>setImmediate(done));
 await tick();
 const card=symbol=>el('symbolTabs').children.find(item=>item.children[0].textContent===symbol);
 const pick=symbol=>card(symbol).children[0].click();
 const feedback=()=>[el('apiError'),el('reconcileStatus'),el('altActionStatus')].map(node=>node.textContent).join(' ');
 const refreshBtc=timers.find(timer=>timer.ms===5000).fn;
 const refreshPosition=timers.find(timer=>timer.fn.name==='refreshPositionAnalysis').fn;
 const refreshReport=timers.find(timer=>timer.fn.name==='refreshReport').fn;
 const poll=timers.find(timer=>timer.fn.name==='refresh'&&timer.ms===1000).fn;
 return {el,rows,btc,verified,requests,confirmations,alerts,operator,tick,card,pick,feedback,refreshBtc,poll,positions,refreshPosition,refreshReport};
}

test('Selected ticker updates on push, expires Last and Mark independently and ignores the previous stream',async()=>{
 let now=100000,nextTimer=0;
 const streams=[],timeouts=new Map(),lifecycle={};
 class EventSource{
  constructor(url){this.url=url;streams.push(this);}
  send(symbol,values){
   this.onmessage({data:JSON.stringify({symbol,contract:'USD-M PERPETUAL',state:'live',live:true,
    lastPrice:69234.51,lastReceivedAt:now,markPrice:69234.06,markReceivedAt:now,maxAgeMs:5000,...values})});
  }
  close(){this.closed=true;}
 }
 function advance(ms){
  now+=ms;
  for(const [id,t] of [...timeouts]){
   if(t.at<=now){timeouts.delete(id);t.fn();}
  }
 }
 const {el,pick,poll,refreshBtc,tick}=await dashboardHarness({browserGlobals:{
  EventSource,Date:class extends Date{static now(){return now;}},
  addEventListener(name,fn){lifecycle[name]=fn;},
  setTimeout(fn,ms){const id=++nextTimer;timeouts.set(id,{fn,at:now+ms});return id;},
  clearTimeout(id){timeouts.delete(id);}
 }});
 const btc=streams[0];
 assert.equal(btc.url,'/api/unified/quote-stream?symbol=BTCUSDT');
 btc.send('BTCUSDT');
 assert.equal(el('btcLastPrice').textContent,'69,234.51');
 assert.equal(el('markPrice').textContent,'69,234.06');
 pick('NEARUSDT');
 assert.equal(btc.closed,true);
 const near=streams[1];
 assert.equal(near.url,'/api/unified/quote-stream?symbol=NEARUSDT');
 assert.equal(el('quoteSymbol').textContent,'NEARUSDT · LAST');
 assert.equal(el('btcLastPrice').textContent,'—');
 assert.equal(el('btcMarketMark').textContent,'—');
 btc.send('BTCUSDT');
 assert.equal(el('btcLastPrice').textContent,'—');
 near.send('BTCUSDT');
 assert.equal(el('btcLastPrice').textContent,'—');
 near.send('NEARUSDT',{lastPrice:2.1774,markPrice:2.174659,markReceivedAt:now-4000});
 // The quote is delivered while the selected position fetch is outstanding.
 assert.equal(el('btcLastPrice').textContent,'2.1774');
 assert.equal(el('btcMarketMark').textContent,'2.174659');
 await tick();await poll();await refreshBtc();
 assert.equal(el('altMark').textContent,'2.174659');
 assert.equal(el('btcLastPrice').textContent,'2.1774');
 pick('NEARUSDT');
 assert.equal(streams.length,2);
 advance(1001);
 assert.equal(el('btcMarketMark').textContent,'—');
 assert.equal(el('btcLastPrice').textContent,'2.1774');
 advance(4000);
 assert.equal(el('btcLastPrice').textContent,'—');
 near.send('NEARUSDT',{live:false,lastPrice:null,markPrice:2.181});
 assert.equal(el('btcLastPrice').textContent,'—');
 assert.equal(el('btcMarketMark').textContent,'2.181');
 near.onerror();
 assert.equal(el('btcMarketMark').textContent,'—');
 assert.equal(el('btcLastState').textContent,'ĐANG KẾT NỐI LẠI');
 near.send('NEARUSDT',{lastPrice:2.185});
 assert.equal(el('btcLastPrice').textContent,'2.185');
 lifecycle.pagehide();
 assert.equal(near.closed,true);
 lifecycle.pageshow({persisted:true});
 assert.equal(el('btcLastPrice').textContent,'—');
 assert.equal(streams[2].url,near.url);
 pick('BTCUSDT');
 assert.equal(streams[2].closed,true);
 near.send('NEARUSDT');
 assert.equal(el('btcLastPrice').textContent,'—');
 assert.equal(el('markPrice').textContent,'—');
});

test('Dashboard shows per-symbol SL/TP management with AUTO off only for a live, attached OCC position',async()=>{
 const {el,rows,btc,pick,card,requests,refreshBtc,poll,tick}=await dashboardHarness();
 const checkpoint={entry:{orderId:101},stop:{id:201},tps:[{id:301}]};
 for(const session of [btc,rows[0],rows[1]]){
  Object.assign(session,{protectedPosition:checkpoint,canResumeManaged:true,recoveryStatus:'monitoring',
   armed:false,halted:false,error:null});
 }
 await refreshBtc();await poll();
 assert.match(el('botState').textContent,/QUẢN LÝ SL\/TP · AUTO OFF/);
 assert.match(card('BTCUSDT').children[1].textContent,/quản lý SL\/TP/);
 assert.equal(card('BTCUSDT').children[2].children[1].textContent,'AUTO OFF');
 pick('XAUUSDT');await tick();
 assert.match(el('altBotStatus').textContent,/quản lý SL\/TP · AUTO OFF/);
 assert.match(card('XAUUSDT').children[1].textContent,/quản lý SL\/TP/);
 assert.doesNotMatch(card('NEARUSDT').children[1].textContent,/quản lý/);
 assert.equal(requests.length,0);
 const work=el('altReconcile').click();
 requests[0].resolve({ok:true,result:{...rows[1],lastRecoveryCheck:123456789}});
 await work;
 assert.match(el('reconcileStatus').textContent,/Đã đối soát XAUUSDT.*Đang quản lý SL\/TP/);
 // A saved checkpoint hint or observed account position alone cannot bypass a failed verification.
 Object.assign(rows[1],{halted:true,protectedPosition:null,canResumeManaged:true});
 Object.assign(btc,{halted:true,protectedPosition:null});await refreshBtc();await poll();
 assert.match(el('botState').textContent,/KHÓA AN TOÀN/);
 assert.equal(el('enabled').disabled,false);
 assert.equal(card('XAUUSDT').children[2].children[1].disabled,false);
 assert.doesNotMatch(el('altBotStatus').textContent,/quản lý SL\/TP/);
 assert.doesNotMatch(el('reconcileStatus').textContent,/Đang quản lý SL\/TP/);
 Object.assign(rows[1],{halted:false,protectedPosition:null,account:{positionQty:1}});
 await poll();
 assert.doesNotMatch(card('XAUUSDT').children[1].textContent,/quản lý SL\/TP/);
 assert.doesNotMatch(el('altBotStatus').textContent,/quản lý SL\/TP/);
});

test('Stepped-stop settings read and save the selected symbol from its own settings control',async()=>{
 const {el,rows,btc,pick,card,requests,refreshBtc,poll,tick}=await dashboardHarness();
 for(const row of rows)row.config={...defaultLiveConfig};
 btc.config=rows[0].config;
 await refreshBtc();await poll();
 const settings=symbol=>card(symbol).children[2].children[0].click();
 settings('BTCUSDT');
 assert.equal(el('autoConfigDetails').open,true);
 assert.equal(el('stepStopEnabled').checked,false);
 el('stepStopEnabled').checked=true;el('save').click();
 assert.equal(requests.at(-1).path,'/control/live/config');
 assert.equal(requests.at(-1).data.stepStopEnabled,true);
 requests.at(-1).resolve({ok:true});rows[0].config.stepStopEnabled=true;await tick();await poll();
 settings('XAUUSDT');await tick();
 assert.equal(el('coinSettingsDialog').open,true);
 assert.equal(el('coinStepStopEnabled').checked,false);
 el('coinCopyBTC').click();
 assert.equal(el('coinStepStopEnabled').checked,true);
 const save=el('coinSave').click();
 assert.equal(requests.at(-1).path,'/control/unified/config');
 assert.equal(requests.at(-1).data.symbol,'XAUUSDT');
 assert.equal(requests.at(-1).data.config.stepStopEnabled,true);
 rows[1].config.stepStopEnabled=true;requests.at(-1).resolve({ok:true});await save;
 pick('NEARUSDT');settings('NEARUSDT');assert.equal(el('coinStepStopEnabled').checked,false);
 settings('XAUUSDT');assert.equal(el('coinStepStopEnabled').checked,true);
});

test('BTC and alt panels show the signed stepped-stop trigger and hide ambiguous or unconfirmed levels',async()=>{
 const {el,pick,positions,refreshPosition,tick}=await dashboardHarness();
 const stop={role:'SL',clientId:'group-SL1',id:12000,status:'NEW',origin:'KHỚP_CHECKPOINT',
  price:2.345678,step:1,quantityBTC:3,sharePercent:100,active:true,confirmed:true};
 const snapshot={status:'open',position:{side:'LONG',quantityBTC:3},slProtected:true,ownershipVerified:true,
  levels:[stop],warnings:[]};
 positions.BTCUSDT={...snapshot,levels:[{...stop,price:98128.16,step:2,clientId:'group-SL2'}]};
 await refreshPosition();
 assert.equal(el('compactSLprice').textContent,'98,128.16');
 assert.match(el('compactSLmeta').textContent,/Sau TP2 · Algo #12000/);
 positions.BTCUSDT.levels.push({...stop,clientId:'group-SL',id:12001});
 await refreshPosition();
 assert.equal(el('compactSLprice').textContent,'—');
 assert.doesNotMatch(el('compactSLmeta').textContent,/Sau TP/);
 positions.XAUUSDT=snapshot;
 pick('XAUUSDT');await tick();
 const labels=()=>el('altOrderLevels').children.map(e=>e.textContent).join(' ');
 assert.match(labels(),/SL sau TP1 2\.345678 · LIVE/);
 positions.NEARUSDT={...snapshot,levels:[{...stop,confirmed:false}]};
 pick('NEARUSDT');
 assert.equal(labels(),'','Switching symbols clears the preceding trigger before the next read completes');
 await tick();assert.doesNotMatch(labels(),/TP1|2\.345678/);
 positions.XAUUSDT={...snapshot,levels:[{...stop,origin:'CHƯA_XÁC_MINH'}]};
 pick('XAUUSDT');await tick();assert.doesNotMatch(labels(),/TP1|2\.345678/);
});

test('Both reconcile controls follow the selected coin through late results, periodic BTC refresh and saved-key reconnection',async()=>{
 const {el,rows,btc,verified,requests,confirmations,tick,pick,feedback,refreshBtc,poll}=await dashboardHarness();
 assert.match(feedback(),/Đã đối soát BTCUSDT/);
 pick('XAUUSDT');await tick();
 assert.match(feedback(),/Phải kiểm tra XAU/);assert.doesNotMatch(feedback(),/BTCUSDT/);
 const xau=el('apiReconcile').click();
 assert.deepEqual(requests.map(({path,data})=>[path,data]),[['/control/unified/reconcile',{symbol:'XAUUSDT'}]]);
 assert.equal(el('altReconcile').disabled,true,'Shared and compact controls prevent duplicate requests for the same coin');
 el('altReconcile').click();assert.equal(requests.length,1);
 pick('NEARUSDT');await tick();await refreshBtc();
 assert.equal(el('altReconcile').disabled,false);assert.doesNotMatch(feedback(),/XAU|BTCUSDT/);
 const near=el('altReconcile').click();
 assert.deepEqual(requests[1].data,{symbol:'NEARUSDT'});assert.equal(requests[1].path,'/control/unified/reconcile');
 rows[1].halted=false;rows[1].error=null;requests[0].resolve({ok:true,result:verified('XAUUSDT')});
 await xau;assert.match(feedback(),/Đang đối soát NEARUSDT/);assert.doesNotMatch(feedback(),/XAU|BTCUSDT/);
 requests[1].resolve({error:'NEAR còn vị thế'},false);await near;await poll();
 assert.match(el('altActionStatus').textContent,/NEARUSDT.*NEAR còn vị thế/);
 pick('XAUUSDT');await tick();await refreshBtc();
 assert.match(el('reconcileStatus').textContent,/Đã đối soát XAUUSDT/);
 assert.doesNotMatch(feedback(),/BTCUSDT|NEARUSDT/);
 rows[1].account.openAlgos=1;rows[1].busy=true;await poll();
 assert.doesNotMatch(feedback(),/sạch lệnh/,'Old success is hidden when an order appears');
 assert.equal(el('apiReconcile').disabled,true);assert.equal(el('altReconcile').disabled,true);
 assert.ok(confirmations[0].includes('XAUUSDT')&&confirmations[1].includes('NEARUSDT'));
 pick('BTCUSDT');btc.connected=false;await refreshBtc();
 assert.equal(el('apiReconcile').disabled,false,'Saved DPAPI key permits reconnection');
 btc.credentialSaved=false;await refreshBtc();assert.equal(el('apiReconcile').disabled,true);
 btc.connected=true;btc.armed=true;await refreshBtc();assert.equal(el('apiReconcile').disabled,true);
 btc.armed=false;await refreshBtc();const work=el('apiReconcile').click();
 assert.deepEqual(requests[2].data,{symbol:'BTCUSDT'});
 requests[2].resolve({ok:true,result:verified('XAUUSDT')});await work;
 assert.match(feedback(),/Chưa đối soát được BTCUSDT/);assert.doesNotMatch(feedback(),/Đã đối soát BTCUSDT/);
});

test('Both AUTO controls can arm a disconnected NEAR session with a connected shared API and keep all guards',async()=>{
 const {el,rows,requests,confirmations,alerts,operator,card,pick,poll}=await dashboardHarness();
 const [btc,xau,near]=rows;
 near.connected=false;
 const auto=()=>card(near.symbol).children[2].children[1];
 pick(near.symbol);await poll();
 for(const [key,value] of [['pendingLimit',{}],['halted',true],['busy',true],['market',{ready:false}]]){
  const before=near[key];near[key]=value;await poll();
  assert.equal(auto().disabled,false);assert.equal(el('altAutoToggle').disabled,false);
  near[key]=before;
 }
 btc.connected=false;await poll();
 assert.equal(auto().disabled,true);assert.match(auto().title,/kết nối API/);
 assert.equal(el('altAutoToggle').disabled,true);assert.match(el('altBotStatus').textContent,/kết nối API/);
 btc.connected=true;await poll();
 assert.equal(auto().disabled,false);assert.equal(el('altAutoToggle').disabled,false);
 operator.answer='CHAP NHAN BTCUSDT FUTURES';await auto().click();
 assert.equal(requests.length,0);assert.match(alerts.at(-1),/NEARUSDT.*Chưa xác nhận/);
 operator.answer='CHAP NHAN NEARUSDT FUTURES';
 const on=auto().click();
 assert.deepEqual(requests[0].data,{symbol:'NEARUSDT',confirmation:operator.answer});
 assert.equal(requests[0].path,'/control/unified/on');assert.ok(confirmations.at(-1).includes('NEARUSDT'));
 assert.equal(el('altAutoToggle').disabled,true);assert.equal(auto().disabled,true);
 el('altAutoToggle').checked=true;await el('altAutoToggle').onchange();assert.equal(requests.length,1);
 requests[0].resolve({error:'XAUUSDT có checkpoint chưa xác minh'},false);await on;
 assert.match(alerts.at(-1),/NEARUSDT.*XAUUSDT/);assert.equal(el('altAutoToggle').checked,false);
 assert.equal(xau.armed,false);assert.equal(btc.armed,false);
 el('altAutoToggle').checked=true;const retry=el('altAutoToggle').onchange();
 assert.deepEqual(requests[1].data,{symbol:'NEARUSDT',confirmation:operator.answer});
 assert.equal(requests[1].path,'/control/unified/on');
 near.armed=true;requests[1].resolve({ok:true});await retry;
 assert.deepEqual(rows.filter(row=>row.armed).map(row=>row.symbol),['NEARUSDT']);
 near.halted=true;near.market.ready=false;btc.connected=false;await poll();
 assert.equal(auto().disabled,false,'OFF must remain available while disconnected and HALTED');
 el('altAutoToggle').checked=false;const off=el('altAutoToggle').onchange();
 assert.equal(requests[2].path,'/control/unified/off');assert.deepEqual(requests[2].data,{symbol:'NEARUSDT'});
 near.armed=false;requests[2].resolve({ok:true});await off;
});

test('Futures reversal switch is visible and persisted separately from AUTO and SL TP configuration',()=>{
 const html=read('BINANCE_UI_PREVIEW.html'),server=read('server.mjs'),
  service=read('futures-browser-service.mjs');
 assert.match(html,/id="reverseToggle"/);
 assert.match(html,/id="reverseState"/);
 assert.match(html,/Đảo chiều theo OCC/);
 assert.match(html,/request\('reverse-mode',\{enabled:value\}\)/);
 assert.match(html,/reverseOnSignal:\$\('reverseToggle'\)\.checked/);
 assert.match(html,/s\.config\.reverseOnSignal===true/);
 assert.match(server,/control\/live\/reverse-mode/);
 assert.match(server,/setReverseOnSignal\(p.enabled\)/);
 assert.match(service,/async reverseManagedPosition\(signal\)/);
 assert.match(service,/reduceOnly:'true'/);
 assert.match(service,/REVERSE_CLOSE_SENDING/);
 assert.match(service,/REVERSE_HALTED/);
 const js=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
 assert.ok(js);assert.doesNotThrow(()=>new Function(js));
});

test('App safely clears only OCC checkpoint orphaned SL TP after FLAT and persists verified history',()=>{
 const html=read('BINANCE_UI_PREVIEW.html'),server=read('server.mjs'),
  svc=read('futures-browser-service.mjs'),build=read('BUILD_PORTABLE.ps1'),
  transport=read('futures-transport.mjs');
 assert.match(html,/<button id="apiReconcile" class="minor">Kiểm tra<\/button>/);
 assert.match(html,/id="historySyncStatus"/);
 assert.match(html,/request\('history-refresh'\)/);
 assert.match(server,/control\/live\/history-refresh/);
 assert.match(server,/periodically\('Binance OCC history',60000,\(\)=>browserFutures\.refreshRealHistory\(\)\)/);
 assert.match(svc,/async reconcileVerifiedClosedPosition\(\{internalLock=false,auto=false\}=\{\}\)/);
 assert.match(svc,/STALE_ALGO_CANCEL_SENDING/);
 assert.match(svc,/algo\.clientAlgoId!==old\.clientId/);
 assert.match(svc,/positionBTC!==0/);
 assert.match(svc,/registerRealOrder\(/);
 assert.match(svc,/refreshRealHistory\(/);
 assert.match(build,/'futures-live-history\.mjs'/);
 assert.match(transport,/'\/fapi\/v1\/allOrders'/);
 assert.match(transport,/'\/fapi\/v1\/allAlgoOrders'/);
 const js=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
 assert.ok(js);assert.doesNotThrow(()=>new Function(js));
});

test('Operator BTCUSDT manual TP1 TP2 TP3 and close-all buttons require confirmation and exact Binance quantities',()=>{
 const html=read('BINANCE_UI_PREVIEW.html'),server=read('server.mjs'),
  service=read('futures-browser-service.mjs'),portable=read('BUILD_PORTABLE.ps1');
 for(const id of ['manualTP1','manualTP2','manualTP3','manualCloseAll','manualActionStatus'])
  assert.match(html,new RegExp('id="'+id+'"'));
 assert.match(html,/function performManualExit\(role\)/);
 assert.match(html,/request\('manual-exit'/);
 assert.match(html,/expectedEntryOrderId:current\.entryOrderId/);
 assert.match(html,/expectedRemainingBTC:current\.remainingBTC/);
 assert.match(html,/manualSnapshot\?\.allowed/);
 assert.match(html,/MANUAL\s?MARKET|MARKET KHÔNG chờ giá TP/);
 assert.match(server,/control\/live\/manual-exit/);
 assert.match(server,/await browserFutures\.manualMarketExit\(p\)/);
 assert.match(service,/async manualMarketExit\(/);
 assert.match(service,/MANUAL_TP_CANCEL_SENDING/);
 assert.match(service,/reduceOnly:'true'/);
 assert.match(service,/MANUAL_EXIT_HALTED/);
 assert.match(portable,/'futures-manual-exit\.mjs'/);
 const js=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
 assert.ok(js);assert.doesNotThrow(()=>new Function(js));
});

test('Windows portable bundles the LIMIT executor imported by Futures service',()=>{
 const builder=read('BUILD_PORTABLE.ps1');
 const service=read('futures-browser-service.mjs'),portfolio=read('unified-portfolio.mjs');
 assert.match(builder,/'futures-limit-entry\.mjs'/);
 assert.match(service,/import\s+\{[^}]*\binstallLimitEntry\b[^}]*\}\s+from\s+['"]\.\/futures-limit-entry\.mjs['"]/);
 assert.match(read('server.mjs'),/periodically\('LIMIT monitor',2500,\(\)=>portfolio\.pollLimits\(\)\)/);
 const pollLimits=portfolio.slice(portfolio.indexOf('async pollLimits()'),portfolio.indexOf('async monitor()'));
 assert.match(pollLimits,/for\(const \[symbol,s\] of this\.sessions\(\)\)[\s\S]*if\(s\.api&&s\.pendingLimit\)/);
 assert.match(pollLimits,/await this\.runMaintenance\(symbol,'pollLimit'\)/);
 const maintenance=portfolio.slice(portfolio.indexOf('runMaintenance(symbol,method)'),portfolio.indexOf('async pollLimits()'));
 assert.match(maintenance,/this\.serial\(async\(\)=>\{\s*const s=this\.get\(symbol\);\s*if\(!s\?\.api\)return;[\s\S]*?await s\[method\]\(\)/);
});

test('Trade sidebar preserves separate API, live quote and scoped Auto settings controls',()=>{
 const html=read('BINANCE_UI_PREVIEW.html');
 const apiStart=html.indexOf('<div class="panel apiPanel">');
 const priceStart=html.indexOf('<div class="panel pricePanel"');
 const configStart=html.indexOf('<div class="panel configPanel">');
 const positionStart=html.indexOf('<section id="btcPositionSection" class="positionSection"');
 assert.ok(apiStart>=0&&priceStart>apiStart&&configStart>priceStart&&positionStart>configStart);
 const api=html.slice(apiStart,priceStart),price=html.slice(priceStart,configStart),config=html.slice(configStart,positionStart);
 const settings=config.match(/<details\b[^>]*id="autoConfigDetails"[^>]*>[\s\S]*?<\/details>/)?.[0];
 assert.ok(settings,'BTC settings must be inside their own details modal');
 assert.doesNotMatch(api,/id="btcMarketTicker"/);
 assert.match(price,/class="marketTicker stale" id="btcMarketTicker"/);
 assert.equal((html.match(/id="btcMarketTicker"/g)||[]).length,1);
 for(const id of ['credentialEditor','apiKey','apiSecret','rememberApi','apiConnect','apiDisconnect','apiForget','apiReconcile'])
  assert.match(api,new RegExp('id="'+id+'"'));
 for(const id of ['marginUSDT','leverage','side','sl','mode','tp1','tp2','tp3','q1','q2','q3','reverseToggle','reverseState','sizingAlert','save','applyLeverage','settingStatus'])
  assert.match(settings,new RegExp('id="'+id+'"'),'BTC setting is outside its modal: '+id);
 assert.match(settings,/<details id="autoConfigDetails" class="autoConfigDetails">/);
 assert.doesNotMatch(settings,/<details id="autoConfigDetails"[^>]* open/);
 assert.match(settings,/id="autoConfigSnapshot"/);
 assert.match(settings,/class="configPrimary"/);
 assert.match(settings,/class="configTargets"/);
 const tradeConfig=settings;
 const tradeInputIds=[...tradeConfig.matchAll(/<label\b[^>]*>[\s\S]*?<(?:input|select)\b[^>]*\bid="([^"]+)"/g)].map(x=>x[1]);
 assert.deepEqual(tradeInputIds,['marginUSDT','leverage','side','entryMode','limitBasis','limitOffsetPct','limitWaitSeconds',
  'sl','mode','tp1','tp2','tp3','q1','q2','q3','reverseToggle','stepStopEnabled','stepStopBufferPct','continuationEnabled','continuationMarginUSDT','continuationMaxAdds']);
 assert.doesNotMatch(settings,/id="squareSaveKey"/);
 assert.match(html,/<section id="squarePanel"[\s\S]*?id="squareSaveKey"/);
 for(const id of ['entryMode','limitBasis','limitOffsetPct','limitWaitSeconds'])
  assert.match(settings,new RegExp('id="'+id+'"'));
 const position=html.slice(positionStart,html.indexOf('</section>',positionStart));
 for(const id of ['cancelLimit','limitInfo']){
  assert.match(position,new RegExp('id="'+id+'"'),'Pending LIMIT action belongs to active position: '+id);
  assert.doesNotMatch(settings,new RegExp('id="'+id+'"'));
 }
 assert.match(html,/\.configPanel \.configTargets\{display:grid;grid-template-columns:/);
 assert.match(html,/\.topgrid\{display:grid;grid-template-columns:minmax\(310px,1\.15fr\) minmax\(260px,\.9fr\) minmax\(350px,1fr\)/);
 assert.match(html,/\.pricePanel \.marketTicker\{flex:1 1 auto;margin:0/);
 assert.match(html,/\.configPanel \.configTargets\{grid-template-columns:repeat\(6,minmax\(0,1fr\)\)/);
 assert.match(html,/@media\(max-width:1220px\)/);
 assert.match(html,/@media\(max-width:750px\)/);
 assert.match(html,/function updateAutoConfigSnapshot\(\)/);
 assert.match(html,/updateAutoConfigSnapshot\(\);/);
 const js=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
 assert.ok(js);assert.doesNotThrow(()=>new Function(js));
});

test('Top KPI uses only all-time verified OCC fills and history retains the independent BTC account income audit',()=>{
 const html=read('BINANCE_UI_PREVIEW.html');
 const top=html.slice(html.indexOf('<section class="kpis">'),html.indexOf('<section class="topgrid">'));
 const history=html.slice(html.indexOf('<section class="below">'),html.indexOf('</section>',html.indexOf('<section class="below">')));
 assert.match(top,/P&amp;L OCC · Toàn thời gian/);
 assert.match(top,/id="occPnlTotal" class="value">—/);
 assert.doesNotMatch(top,/id="realNet"|binanceIncomeTotal|30 ngày/i);
 assert.match(history,/id="realNet"/);
 assert.match(history,/id="occScopeWarning"/);
 assert.match(history,/id="incomeReconcileSummary"/);
 assert.match(html,/matchedTradeIncomeUSDT/);
 assert.match(html,/unmatchedTradeIncomeUSDT/);
 assert.match(html,/không sử dụng Net OCC làm tổng P&L tài khoản/);
 const js=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
 assert.ok(js);assert.doesNotThrow(()=>new Function(js));
});
test('Dashboard renders verified all-symbol PnL, real zero, empty history and read failure independently of a selected symbol',async()=>{
 let result={fillCount:45,netUSDT:-23.845,nonUSDTFeeFills:2},ok=true;
 const {el,pick,tick,refreshReport}=await dashboardHarness({occPnl:()=>({ok,json:async()=>result})});
 const total=el('occPnlTotal'),card=el('occPnlCard');
 assert.equal(total.textContent,'-23.845 USDT*');assert.match(card.title,/45 lượt khớp/);
 assert.match(card.title,/2 lượt khớp có phí ngoài USDT/);
 pick('NEARUSDT');await tick();assert.equal(total.textContent,'-23.845 USDT*');
 const refresh=async()=>{void refreshReport();await tick();};
 result={fillCount:8,netUSDT:0,nonUSDTFeeFills:0};await refresh();
 assert.equal(total.textContent,'0 USDT');assert.doesNotMatch(card.title,/chưa quy đổi/);
 result={fillCount:0,netUSDT:null,nonUSDTFeeFills:0};await refresh();
 assert.equal(total.textContent,'—');assert.match(card.title,/Chưa ghi nhận/);
 ok=false;await refresh();assert.equal(total.textContent,'—');assert.match(card.title,/Chưa đọc được/);
});
test('BTC position is one full-width horizontal panel BELOW API and Auto settings, not the third top-grid column',()=>{
 const html=read('BINANCE_UI_PREVIEW.html');
 const top=html.indexOf('<section class="topgrid">');
 const position=html.indexOf('<section id="btcPositionSection" class="positionSection"');
 const history=html.indexOf('<section class="below">');
 assert.ok(top>=0&&position>top&&history>position);
 const upper=html.slice(top,position),section=html.slice(position,history);
 assert.doesNotMatch(upper,/class="panel accountPanel"|id="positionAnalysis"/);
 assert.match(upper,/class="panel apiPanel"/);
 assert.match(upper,/class="panel configPanel"/);
 assert.match(section,/class="panel accountPanel"/);
 assert.match(section,/id="positionAnalysis"/);
 assert.equal((html.match(/class="panel accountPanel"/g)||[]).length,1);
 assert.equal((html.match(/class="positionSection"/g)||[]).length,2);
 for(const id of ['riskHeadline','riskUpdated','riskSummary','positionAnalysis',
  'entryPrice','markPrice','liqPrice','btcPnl','marginMode','accountLeverage',
  'botState','autoHint','compactSLprice','compactTP1price','compactTP2price','compactTP3price',
  'compactSLpnl','compactTP1pnl','compactTP2pnl','compactTP3pnl','manualTP1','manualTP2',
  'manualTP3','manualCloseAll','manualActionStatus','riskAlerts'])
  assert.match(section,new RegExp('id="'+id+'"'),'Missing full-width position element '+id);
 assert.match(html,/grid-template-rows:48px 90px auto auto minmax\(180px,1fr\) 20px/);
 assert.match(html,/\.topgrid\{display:grid;grid-template-columns:minmax\(310px,1\.15fr\) minmax\(260px,\.9fr\) minmax\(350px,1fr\)/);
 assert.match(html,/\.positionSection>\.accountPanel\{\s*display:grid/);
 assert.match(html,/\.positionSection \.positionGrid\{\s*grid-column:1\/-1;grid-row:4;\s*grid-template-columns:repeat\(6,minmax\(0,1fr\)\)/);
 assert.match(html,/\.positionSection \.compactRows\{\s*display:grid;grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
 assert.match(html,/@media\(max-width:1120px\)/);
 assert.match(html,/@media\(max-width:900px\)/);
 assert.match(html,/@media\(max-width:540px\)/);
 // No change to trading actions or Binance data refresh cadence.
 assert.match(html,/request\('manual-exit'/);
 assert.match(html,/setInterval\(refreshPositionAnalysis,12000\)/);
 assert.doesNotMatch(section,/overflow-y:auto|style="overflow:/);
 const js=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
 assert.ok(js);assert.doesNotThrow(()=>new Function(js));
});

test('Missing 0/4 SL-TP on Binance offers consented recovery from actual OCC fills',()=>{
 const html=read('BINANCE_UI_PREVIEW.html'),server=read('server.mjs');
 const svc=read('futures-browser-service.mjs'),build=read('BUILD_PORTABLE.ps1');
 assert.match(html,/id="repairProtection"/);
 assert.match(html,/id="repairProtectionStatus"/);
 assert.match(html,/\/api\/binance\/protection-repair-preview/);
 assert.match(html,/request\('protection-repair',\{/);
 assert.match(html,/KHOI PHUC SL TP BTCUSDT/);
 assert.match(html,/data\.algoCount===0&&data\.normalOrderCount===0/);
 assert.match(server,/\/control\/live\/protection-repair/);
 assert.match(server,/\/api\/binance\/protection-repair-preview/);
 assert.match(svc,/import \{installProtectionRepair\} from '\.\/futures-protection-repair\.mjs'/);
 assert.match(build,/'futures-protection-repair\.mjs'/);
 assert.doesNotMatch(html,/autoRepair\(\)|sendStopOnRender/);
});

test('Windows dashboard shows Binance unlinked realized fills separately and never counts them as OCC trades',()=>{
 const html=read('BINANCE_UI_PREVIEW.html');
 const service=read('futures-browser-service.mjs');
 const history=read('futures-live-history.mjs');
 const ledger=read('binance-live-stats.mjs');
 assert.match(html,/id="unlinkedBinanceHistory"/);
 assert.match(html,/id="exchangeHistoryStatus"/);
 assert.match(html,/unmatchedRealizedOrders/);
 assert.match(html,/CHƯA XÁC MINH THUỘC OCC/);
 assert.match(history,/fetchExchangeTrades7Days/);
 assert.match(service,/syncExchangeTrades/);
 assert.match(ledger,/BINANCE_USER_TRADES_UNATTRIBUTED/);
 assert.doesNotMatch(html,/liveReport\.exchangeHistory\.unmatchedRealizedOrders\.reduce/);
});

test('Windows history shows independent audited 30-day Binance PnL alongside unmatched OCC fills',()=>{
 const html=read('BINANCE_UI_PREVIEW.html'),history=read('futures-live-history.mjs'),
  report=read('binance-live-stats.mjs');
 assert.match(html,/id="incomeAuditSummary"/);
 assert.match(html,/BINANCE BTCUSDT 30 NGÀY \(toàn tài khoản\)/);
 assert.match(html,/id="incompleteOccHistory"/);
 assert.match(html,/entryOrderId/);
 assert.match(html,/incomeAudit30/);
 assert.match(html,/month\?\.complete30d/);
 assert.match(html,/id="unlinkedBinanceHistory"/);
 assert.match(history,/fetchWindowedOrderHistory/);
 assert.match(history,/fetchExchangeTrades30Days/);
 assert.match(history,/fetchIncome30Days/);
 assert.match(report,/incomeMonthComplete/);
 assert.match(report,/accountNetExFunding30dUSDT/);
});

test('Windows Binance dashboard inline JS remains parseable after 30-day PnL changes',()=>{
 const html=read('BINANCE_UI_PREVIEW.html');
 const inline=html.match(/<script>([\s\S]*?)<\/script>/);
 assert.ok(inline&&inline[1]);
 assert.doesNotThrow(()=>new Function(inline[1]));
});

test('Windows resumed protected OCC accepts explicit MARKET reversal even with LIMIT entry setting',()=>{
 const html=read('BINANCE_UI_PREVIEW.html'),svc=read('futures-browser-service.mjs');
 assert.match(html,/ĐẢO CHIỀU LUÔN DÙNG MARKET/);
 assert.match(html,/AUTO ON · ĐẢO OCC MARKET/);
 assert.match(html,/Đảo chiều MARKET đang bật/i);
 assert.match(html,/s\.config\?\.reverseOnSignal/);
 assert.match(svc,/if\(existing&&this\.observeExistingOnly&&!this\.config\.reverseOnSignal\)/);
 assert.match(svc,/if\(!reverseCompleted&&this\.config\.entryMode==='LIMIT_PULLBACK'\)/);
 assert.match(svc,/let quotePrice=reverseCompleted\?preparedReversePrice:null/);
 const limit=svc.slice(svc.indexOf("if(!reverseCompleted&&this.config.entryMode==='LIMIT_PULLBACK')"),svc.indexOf('let plan;',svc.indexOf('async signal(')));
 assert.match(limit,/const a=await this\.inspect\(\);\s*quotePrice=await liveQuote\(\);\s*await this\.submitLimit\(signal,a,quotePrice,guardFreshEntry\)/);
 const entry=svc.slice(svc.indexOf('let plan;',svc.indexOf('async signal(')),svc.indexOf('if(reverseCompleted&&',svc.indexOf('async signal(')));
 assert.match(entry,/if\(reverseCompleted\)/);
 assert.match(entry,/\}else\{\s*const a=await this\.inspect\(\);\s*quotePrice=await liveQuote\(\);[\s\S]*?guardFreshEntry\(\)/);
 assert.match(svc,/if\(existing\)\{\s+\/\/ Complete quote\/lot\/collateral validation BEFORE reduceOnly closes LONG/);
 assert.doesNotThrow(()=>new Function(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
});

test('Manual alt exits dispatch the permitted analysis token, block repeats, and retain results on the original symbol',async()=>{
 const {el,rows,pick,requests,confirmations,operator,tick,positions,poll}=await dashboardHarness();
 const snapshot=(entry,quantity)=>({status:'open',position:{side:'SHORT',quantityBTC:quantity,entryPrice:2,markPrice:1.9},
  warnings:['Dữ liệu SL/TP đang đồng bộ'],levels:[],manual:{allowed:true,entryOrderId:entry,remainingBTC:quantity,
   TP1:null,TP2:null,TP3:{quantityBTC:quantity},ALL:{quantityBTC:quantity}}});
 rows[2].protectedPosition=null;positions.NEARUSDT=snapshot('near-entry',12);positions.XAUUSDT=snapshot('xau-entry',.1);
 pick('NEARUSDT');await tick();
 assert.equal(el('altManualTP3').disabled,false);assert.equal(el('altManualClose').disabled,false);
 assert.equal(el('altManualTP1').disabled,true);assert.equal(el('altManualTP2').disabled,true);
 operator.answer='XAC NHAN TP3 NEARUSDT';
 const work=el('altManualTP3').click();
 assert.equal(requests.length,1);assert.equal(confirmations.length,1);
 assert.equal(requests[0].path,'/control/unified/manual-exit');
 assert.deepEqual(requests[0].data,{symbol:'NEARUSDT',role:'TP3',confirmation:'XAC NHAN TP3 NEARUSDT',
  expectedEntryOrderId:'near-entry',expectedRemainingBTC:12});
 assert.match(el('altActionStatus').textContent,/Đang chốt TP3 NEARUSDT/);
 assert.equal(el('altManualClose').disabled,true);
 await el('altManualClose').onclick();assert.equal(requests.length,1);assert.equal(confirmations.length,1);
 pick('XAUUSDT');await tick();assert.equal(el('altManualClose').disabled,false);
 pick('NEARUSDT');await tick();assert.equal(el('altManualClose').disabled,true);
 assert.match(el('altActionStatus').textContent,/Đang chốt TP3 NEARUSDT/);
 pick('XAUUSDT');await tick();
 positions.NEARUSDT={status:'flat',position:null,warnings:[],manual:{allowed:false}};
 requests[0].resolve({ok:true,result:{ok:true,closedBTC:12,remainingBTC:0}});await work;
 assert.doesNotMatch(el('altActionStatus').textContent,/Đã xác minh chốt TP3 NEARUSDT/);
 pick('NEARUSDT');await tick();await poll();
 assert.match(el('altActionStatus').textContent,/Đã xác minh chốt TP3 NEARUSDT.*Còn 0 NEAR/);
 assert.equal(el('altManualClose').disabled,true);assert.equal(requests.length,1);
});

test('Manual alt cancellation and rejected requests remain visible through account refresh',async()=>{
 const {el,rows,pick,requests,operator,tick,positions,poll}=await dashboardHarness();
 rows[2].protectedPosition=null;
 positions.NEARUSDT={status:'open',position:{side:'LONG',quantityBTC:7,entryPrice:2,markPrice:2.1},levels:[],
  warnings:[],manual:{allowed:true,entryOrderId:'near-2',remainingBTC:7,ALL:{quantityBTC:7}}};
 pick('NEARUSDT');await tick();
 operator.confirm=false;await el('altManualClose').click();
 assert.equal(requests.length,0);assert.match(el('altActionStatus').textContent,/Đã hủy chốt toàn bộ NEARUSDT/);
 operator.confirm=true;operator.answer='XAC NHAN ALL XAUUSDT';await el('altManualClose').click();
 assert.equal(requests.length,0);assert.match(el('altActionStatus').textContent,/Chưa xác nhận chốt toàn bộ NEARUSDT/);
 operator.answer='XAC NHAN ALL NEARUSDT';const work=el('altManualClose').click();
 requests[0].resolve({error:'Khối lượng đã thay đổi, đọc lại Binance'},false);await work;await poll();
 assert.match(el('altActionStatus').textContent,/Chưa xác minh chốt toàn bộ NEARUSDT.*Khối lượng đã thay đổi/);
 assert.equal(requests.length,1);
 assert.equal(el('altManualClose').disabled,false);
 positions.NEARUSDT.manual.entryOrderId=null;pick('XAUUSDT');await tick();pick('NEARUSDT');await tick();
 await el('altManualClose').click();
 assert.equal(requests.length,1);assert.match(el('altActionStatus').textContent,/Chưa xác minh được phần vị thế NEARUSDT/);
});

test('Shared settings editor saves the profile independently, then explicitly links a symbol',async()=>{
 const {el,rows,pick,requests,poll,operator}=await dashboardHarness();
 for(const r of rows)r.config={...defaultLiveConfig};
 await poll();pick('NEARUSDT');
 el('defaultSettings').click();
 assert.equal(el('coinApplyLeverage').hidden,true);
 el('coinMargin').value='123';el('coinStepStopBufferPct').value='0,2';
 operator.confirm=false;const n=requests.length;
 await el('coinSave').click();assert.equal(requests.length,n);
 operator.confirm=true;
 const saving=el('coinSave').click(),req=requests.at(-1);
 assert.equal(req.path,'/control/unified/default-config');
 assert.equal(req.data.config.marginUSDT,123);
 assert.equal(req.data.config.stepStopBufferPct,'0.2');
 assert.equal(req.data.expected,null);
 req.resolve({ok:true,result:{config:req.data.config,updated:[]}});await saving;
 const linking=el('coinUseDefault').click(),link=requests.at(-1);
 assert.equal(link.path,'/control/unified/use-default');assert.equal(link.data.symbol,'NEARUSDT');
 link.resolve({ok:true,result:{symbol:'NEARUSDT',config:req.data.config}});await linking;
 assert.equal(el('coinUseDefault').hidden,true);
});
