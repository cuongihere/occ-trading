import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');

test('One Windows trading screen has one Binance fill chart and Auto settings popup',()=>{
 const page=read('BINANCE_UI_PREVIEW.html');
 const a=page.indexOf('<header class="topbar">');
 const b=page.indexOf('<section class="kpis">');
 const c=page.indexOf('<main class="terminalWorkspace">');
 const end=page.indexOf('</main>',c);
 const f=page.indexOf('<details class="historyDrawer"');
 assert.ok(a>=0&&b>a&&c>b&&end>c&&f>end,'Header, account summary, workspace and history order');
 const workspace=page.slice(c,end);
 const watch=workspace.match(/<aside class="terminalWatch">[\s\S]*?<\/aside>/)?.[0];
 const trade=workspace.match(/<aside class="terminalTrade">[\s\S]*?<\/aside>/)?.[0];
 const chart=workspace.match(/<section class="chartWorkbench panel"[^>]*>[\s\S]*?<\/section>/)?.[0];
 assert.ok(watch&&trade&&chart,'Workspace needs separate watchlist, chart and trade sidebar');
 assert.match(watch,/id="symbolTabs"/);
 assert.match(trade,/<section class="topgrid">/);
 assert.match(trade,/id="btcPositionSection"/);
 assert.match(trade,/id="altPositionSection"/);
 assert.doesNotMatch(trade,/id="tradeCompareFrame"/);
 assert.equal((page.match(/id="tradeCompareFrame"/g)||[]).length,1);
 const frame=chart.match(/<iframe\b[^>]*\bid="tradeCompareFrame"[^>]*>/)?.[0];
 assert.ok(frame);
 const source=frame.match(/\bsrc="([^"]+)"/)?.[1];assert.ok(source);
 const url=new URL(source,'http://127.0.0.1:8080');
 assert.equal(url.origin,'http://127.0.0.1:8080');
 assert.equal(url.pathname,'/occ-compare');
 assert.equal(url.searchParams.get('embed'),'1');
 assert.equal(url.searchParams.get('view'),'real');
 assert.equal(url.searchParams.get('dashboard'),'1');
 assert.match(trade,/<details id="autoConfigDetails" class="autoConfigDetails">/);
 const settings=page.match(/<dialog id="coinSettingsDialog"[^>]*>[\s\S]*?<\/dialog>/)?.[0];
 assert.ok(settings,'Per-symbol settings dialog must exist');
 for(const id of ['coinMargin','coinLeverage','coinSide','coinSl','coinEntryMode',
  'coinTpMode','coinTp1','coinTp2','coinTp3','coinQty1','coinQty2','coinReverse',
  'coinLimitBasis','coinLimitOffset','coinLimitWait','coinSave','coinApplyLeverage'])
  assert.match(settings,new RegExp('id="'+id+'"'),'Per-symbol setting is outside its dialog: '+id);
 assert.match(page,/id="chartWorkbench"/);
 assert.match(page,/href="#chartWorkbench"/);
 assert.match(page,/class="historyDrawerSummary"/);
 assert.match(page,/id="historyDrawerBrief"/);
 assert.match(page,/id="enabled"/);
 assert.match(page,/id="reverseToggle"/);
 assert.match(page,/id="repairProtection"/);
 assert.match(page,/id="manualCloseAll"/);
 assert.match(page,/id="realHistory"/);
 assert.match(page,/id="unlinkedBinanceHistory"/);
 assert.match(page,/id="incomeReconcileSummary"/);
 assert.match(page,/historyDrawer'\)\.addEventListener\('toggle'/);
 const scripts=page.match(/<script>([\s\S]*?)<\/script>/g)||[];
 assert.ok(scripts.length);
 for(const script of scripts)assert.doesNotThrow(()=>new Function(script.replace(/^<script>/,'').replace(/<\/script>$/,'')));
});

test('Dual chart frame embeds same-origin only with compact UI and read-only API',()=>{
 const server=read('server.mjs'),chart=read('OCC_COMPARE.html');
 assert.match(server,/req\.url\.startsWith\('\/occ-compare'\)/);
 assert.match(server,/frame-ancestors 'self'/);
 assert.match(chart,/__occParams\.get\('embed'\)==='1'/);
 assert.match(chart,/html\.embed main\{max-width:none;padding:2px 3px\}/);
 assert.match(chart,/html\.embed canvas\{height:286px/);
 assert.match(chart,/html\.embed header,html\.embed main>\.note,html\.embed main>\.foot,html\.embed #tv/);
 assert.match(chart,/id="reference"/);
 assert.match(chart,/id="execution"/);
 assert.match(chart,/html\.realonly \.grid\{grid-template-columns:1fr\}/);
 assert.match(chart,/html\.realonly \.refPanel,html\.realonly \.comparePanel/);
 assert.match(read('BINANCE_UI_PREVIEW.html'),/id="openConfigBtn"/);
 assert.match(read('BINANCE_UI_PREVIEW.html'),/id="closeConfigBtn"/);
 assert.match(chart,/id="rows"/);
 assert.match(chart,/\/api\/binance\/occ-chart-compare/);
 assert.doesNotMatch(chart,/request\('connect'|\/control\/live\/on|\/control\/live\/manual-exit/);
 const blocks=chart.match(/<script(?:[^>]*)>([\s\S]*?)<\/script>/g)||[];
 for(const block of blocks){
  const js=block.slice(block.indexOf('>')+1,block.lastIndexOf('</script>'));
  assert.doesNotThrow(()=>new Function(js));
 }
});

test('Trading core and native credential storage unchanged by unified dashboard',()=>{
 const build=read('BUILD_PORTABLE.ps1'),server=read('server.mjs');
 assert.match(build,/'BINANCE_UI_PREVIEW\.html'/);
 assert.match(build,/'OCC_COMPARE\.html'/);
 assert.match(server,/readVerifiedChartHistory/);
 assert.match(server,/portfolio\.handleSignal\('BTCUSDT',executionSignal,\(\)=>feed\.generation===generation&&feed\.healthy\(\),/);
 assert.match(server,/req\.url==='\/binance'/);
});

test('Each watchlist coin has separate Settings and AUTO controls; bulk-on duplicates are removed',()=>{
 const page=read('BINANCE_UI_PREVIEW.html');
 const header=page.slice(page.indexOf('<header class="topbar">'),page.indexOf('</header>'));
 const symbols=page.slice(page.indexOf('<section class="symbolStrip"'),page.indexOf('<section class="chartWorkbench'));
 for(const id of ['enabled','altAutoControl','altAutoToggle','altAutoLabel'])
  assert.match(header,new RegExp('id="'+id+'"'));
 assert.match(page,/#autoWrap,#altAutoControl\{display:none!important/);
 assert.match(page,/body\.coinAlt #altAutoControl\{display:none!important/);
 assert.doesNotMatch(symbols,/id="autoAllOn"|id="includeInAll"|BẬT AUTO TỔNG|AUTO tổng/);
 assert.match(symbols,/id="autoAllOff"/);
 assert.match(symbols,/DỪNG AUTO TẤT CẢ/);
 assert.match(page,/el\('altAutoLabel'\)\.textContent=selected/);
 assert.match(page,/el\('altAutoToggle'\)\.onchange=\(\)=>toggleAuto\(selected,el\('altAutoToggle'\)\.checked\)/);
 const render=page.slice(page.indexOf('function render(){',page.indexOf('function choose(symbol)')),page.indexOf('async function refresh(){',page.indexOf('function choose(symbol)')));
 assert.match(render,/for\(const row of model\.rows\)/);
 assert.match(render,/settings\.onclick=\(\)=>\{choose\(row\.symbol\);el\('openCoinSettings'\)\.click\(\);\}/);
 assert.match(render,/auto\.onclick=\(\)=>toggleAuto\(row\.symbol,!\(row\.armed\|\|row\.autoRequested\)\)/);
 assert.match(render,/auto\.disabled=Boolean\(reason\)/);
 assert.match(render,/actions\.append\(settings,auto\);card\.append\(btn,market,actions\)/);
 assert.match(render,/row\.lastSignal\.message/);
 assert.match(page,/L\/S lịch sử trên chart chỉ để tham chiếu/);
 assert.doesNotMatch(page,/el\('autoAllOn'\)|el\('includeInAll'\)/);
});
