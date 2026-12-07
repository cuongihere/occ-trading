// Called from Windows CI with a disposable, freshly extracted release ZIP.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const run = promisify(execFile);
const app = resolve(process.argv[2]);
const data = join(app, 'data');
assert.equal(process.platform, 'win32');
assert.ok(!existsSync(data), 'Smoke test needs a fresh archive without user data');
mkdirSync(data);
writeFileSync(join(data, 'keep.txt'), 'installation data');
const bootsFile = join(app, 'smoke-pids.txt');
const boots = () => readFileSync(bootsFile, 'utf8').trim().split(/\s+/).map(Number);
appendFileSync(join(app, 'server.mjs'), `
import {appendFileSync as recordSmokeBoot} from 'node:fs';
recordSmokeBoot(new URL('./smoke-pids.txt', import.meta.url), process.pid + '\\n');
`);
const offline = join(app, 'offline-smoke.mjs');
writeFileSync(offline, "globalThis.fetch = async () => {throw new Error('Offline smoke test')};\n");

const socket = createServer();
await new Promise(resolveListen => socket.listen(0, '127.0.0.1', resolveListen));
const port = socket.address().port;
await new Promise(resolveClose => socket.close(resolveClose));
const base = 'http://127.0.0.1:' + port;
const environment = {...process.env, PORT: String(port), DATA_DIR: data, OCC_NO_BROWSER: '0',
  NODE_OPTIONS: '--import=' + pathToFileURL(offline).href};
const launch = () => run('wscript.exe', ['//B', '//Nologo', join(app, 'START_WINDOWS.vbs')],
  {cwd: app, env: environment, timeout: 60000});
const get = path => fetch(base + path, {signal: AbortSignal.timeout(2500)});
const status = async () => (await get('/api/app/status')).json();
const control = (action, token) => fetch(base + '/control/app/' + action, {
  method: 'POST', signal: AbortSignal.timeout(5000),
  headers: {'Content-Type':'application/json', Origin:base, 'X-OCC-Local':'1', 'X-OCC-Lifecycle':token},
  body: '{}'
});
async function until(message, read) {
  const end = Date.now() + 45000;
  let lastError;
  do {
    try { const value = await read(); if (value) return value; }
    catch (error) { lastError = error; }
    await delay(250);
  } while (Date.now() < end);
  throw new Error(message, {cause:lastError});
}
function portReleased() {
  const probe = createServer();
  return new Promise(resolveProbe => {
    probe.once('error', () => resolveProbe(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolveProbe(true)));
  });
}
// The supervisor logs this only after Windows accepts the URL through its HTTP association.
// This remains deterministic if the OS hands the URL to an already running browser.
const launcherLog = join(data, 'logs', 'launcher.log');
function browserDispatches() {
  if (!existsSync(launcherLog)) return 0;
  const success = 'Opened ' + base + '/binance in the default browser.';
  return readFileSync(launcherLog, 'utf8').split(/\r?\n/).filter(line => line.endsWith(success)).length;
}

try {
  await launch();
  const first = await until('OCC did not start from the hidden launcher', async () => {
    const result = await status();
    return result.app === 'occ-futures' && result.state === 'running' && result;
  });
  await until('Windows did not accept the dashboard URL', () => browserDispatches() === 1);
  // Once the initial double-click debounce expires, the launcher can reopen a closed tab.
  await delay(5100);
  await launch();
  await until('An explicit relaunch did not reopen the dashboard', () => browserDispatches() === 2);
  assert.equal((await status()).instanceId, first.instanceId);
  const before = '<!-- OCC portable CI updated dashboard -->';
  assert.ok(!(await (await get('/binance')).text()).includes(before));
  appendFileSync(join(app, 'BINANCE_UI_PREVIEW.html'), before);
  assert.equal((await control('restart', first.token)).status, 202);
  const next = await until('New server did not take over the same port', async () => {
    const result = await status();
    return result.app === first.app && result.instanceId !== first.instanceId && result.state === 'running' && result;
  });
  assert.notEqual(next.token, first.token);
  assert.ok((await (await get('/binance')).text()).includes(before), 'Restart must load updated files');
  assert.equal((await (await get('/api/binance/live-status')).json()).armed, false);
  assert.equal((await control('stop', first.token)).ok, false, 'An old tab cannot stop the replacement');
  assert.equal((await control('stop', next.token)).status, 202);
  await until('Server kept its port after Stop', portReleased);
  await until('Server process survived Stop', () => boots().every(pid => {
    try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
  }));
  await until('Supervisor did not observe the clean stop', () =>
    readFileSync(launcherLog, 'utf8').includes('Server exited with code 0'));
  assert.equal(browserDispatches(), 2, 'Restart and Stop must not open another browser tab');
  assert.ok(!existsSync(join(data, 'app-browser-profile')), 'The launcher must use the normal browser profile');
  const processes = boots();
  assert.equal(processes.length, 2, 'Exactly one Node process per generation');
  assert.equal(new Set(processes).size, 2);
  assert.equal(readFileSync(join(data, 'keep.txt'), 'utf8'), 'installation data');
  const lock = new DatabaseSync(join(data, 'runner-lock.sqlite'));
  try { lock.exec('BEGIN EXCLUSIVE; ROLLBACK'); } finally { lock.close(); }
  console.log('Hidden VBS launch, Windows default HTTP handler, explicit reopen, same-port reload without another browser launch, AUTO OFF, stale-tab rejection, server stop and SQLite release passed.');
} catch (error) {
  for (const name of ['launcher.log', 'server-errors.log', 'bootstrap.log']) {
    const log = join(data, 'logs', name);
    if (existsSync(log)) console.error(name, readFileSync(log, 'utf8').slice(-1800));
  }
  try { await control('stop', (await status()).token); } catch {}
  throw error;
}
