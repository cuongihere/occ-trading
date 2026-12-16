import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read = path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
test('portable launcher bootstraps local verified runtime',()=>{
 const bat=read('START_WINDOWS.bat'),hidden=read('START_WINDOWS.vbs');
 const launcher=read('RUN_WINDOWS.ps1'),script=read('BOOTSTRAP_RUNTIME.ps1');
 assert.match(bat,/WindowStyle Hidden.*RUN_WINDOWS\.ps1/i);
 assert.match(hidden,/RUN_WINDOWS\.ps1.*0, False/i);
 assert.match(launcher,/BOOTSTRAP_RUNTIME\.ps1/i);
 assert.match(launcher,/runtime\\node\.exe/i);
 assert.doesNotMatch(bat+hidden+launcher,/npm install|winget|choco install/i);
 assert.match(script,/nodejs\.org\/dist\//i);
 assert.match(script,/Get-FileHash/i);
 assert.match(script,/ZIP SHA256 mismatch/i);
 assert.match(script,/node\.exe SHA256 mismatch/i);
 assert.match(script,/Join-Path \$app 'runtime'/i);
});
test('Windows opens the dashboard through its HTTP association and never manages the browser process',()=>{
 const launcher=read('RUN_WINDOWS.ps1');
 const open=launcher.slice(launcher.indexOf('function Open-Dashboard'),launcher.indexOf('[void][IO.Directory]'));
 assert.match(launcher,/\$appUrl = "\$baseUrl\/binance"/);
 assert.match(open,/^\s*Start-Process -FilePath \$appUrl -ErrorAction Stop\s*$/m);
 assert.doesNotMatch(launcher,/msedge\.exe|chrome\.exe|firefox\.exe|browser\.exe|--app=|--user-data-dir|CloseMainWindow|Stop-Process|\.Kill\(\)/i);
});
test('runtime hashes match source documentation',()=>{
 const ps=read('BOOTSTRAP_RUNTIME.ps1'),doc=read('RUNTIME_SOURCE.txt');
 for(const hash of ['ca1bff5d8ead13c9f2ea404a176db46bd430704d5b5113734049fa365e7799e2','1c331340fa6cac5e4294725959070a143fa0507195a78ad77eed7943f719aac9']){
  assert.ok(ps.includes(hash));assert.ok(doc.includes(hash));
 }
});
test('Server is Futures-only and Paper routes are gone',()=>{
 const server=read('server.mjs');
 assert.match(server,/req\.url==='\/binance'/);
 assert.match(server,/OCCSignalEngine/);
 assert.match(server,/Location:'\/binance'/);
 assert.doesNotMatch(server,/from '\.\/store\.mjs'|from '\.\/stats\.mjs'/);
 assert.doesNotMatch(server,/\/control\/start|\/control\/pause|\/api\/state|dashboard\.html|new Store\(/);
 assert.match(server,/req\.url==='\/api\/square\/status'/);
 assert.match(server,/req\.url==='\/control\/live\/square\/on'/);
});
test('Windows workflow tests and bundles all required runtime files',()=>{
 const build=read('BUILD_PORTABLE.ps1'),workflow=read('.github/workflows/windows-portable.yml');
 for(const file of ['server.mjs','server-feed.mjs','market-quote-stream.mjs','second-candles.mjs','occ-signal-engine.mjs','futures-auto-setup.mjs',
  'entry-comparison.mjs','entry-comparison-market.mjs','entry-comparison-service.mjs','entry-comparison-store.mjs',
  'square-publisher.mjs','square-chart-render.mjs','START_WINDOWS.bat',
  'START_WINDOWS.vbs','RUN_WINDOWS.ps1','BOOTSTRAP_RUNTIME.ps1','occ-pnl-worker.mjs'])
  assert.ok(build.includes("'"+file+"'"),'missing build asset: '+file);
 assert.match(workflow,/node --test/);
 assert.match(workflow,/BUILD_PORTABLE\.ps1/);
 assert.match(workflow,/actions\/upload-artifact@v4/);
});

test('Unified Futures keeps isolated execution and packages read-only Square scanners',()=>{
 const server=read('server.mjs'),ui=read('BINANCE_UI_PREVIEW.html');
 const build=read('BUILD_PORTABLE.ps1'),transport=read('futures-transport.mjs');
 for(const removed of ['multi-auto-worker.mjs','multi-auto-sizing.mjs','OCC_SCANNER.html'])
  assert.ok(!build.includes("'"+removed+"'"),'removed component still in portable: '+removed);
 assert.match(build,/'occ-square-scanner\.mjs'/);
 assert.match(server,/OccSquareScanner/);
 assert.match(server,/watchlistScanner/);
 assert.match(server,/allScanner/);
 assert.match(server,/\/api\/square\/scanners/);
 assert.match(server,/\/control\/live\/square\/watchlist\/config/);
 assert.match(server,/\/control\/live\/square\/all\/config/);
 assert.match(server,/\/control\/unified\//);
 assert.match(transport,/OCC_UNIFIED_SYMBOL_EXECUTOR/);
 assert.doesNotMatch(server,/browserFutures\.setSquarePublisher\s*\(/);
 assert.doesNotMatch(ui,/id="(?:squareEnabled|squareBtcDaily)"/);
 for(const id of ['squareTab','squarePanel','squareKey','squareHistoryRows','squareListEnabled','squareListSymbols',
  'squareListPerCycle','squareListDaily','squareAllEnabled','squareAllPerCycle','squareAllDaily'])
  assert.match(ui,new RegExp('id="'+id+'"'));
 const square=read('square-publisher.mjs');
 assert.match(square,/async onSignal\(/);
 assert.match(square,/entry\.symbol!=='BTCUSDT'/);
 assert.doesNotMatch(read('occ-square-scanner.mjs'),/FuturesTransport|\.post\('\/fapi\/v1\/order'/);
});

test('Windows portable must not package Paper Trading code',()=>{
 const build=read('BUILD_PORTABLE.ps1'),start=read('RUN_WINDOWS.ps1');
 for(const item of ['dashboard.html','store.mjs','stats.mjs','engine.mjs']){
  assert.ok(!build.includes("'"+item+"'"),'paper module packaged: '+item);
 }
 assert.match(start,/\/binance/);
 assert.doesNotMatch(start,/Simulation starts|OCC PAPER|No real orders/);
});
