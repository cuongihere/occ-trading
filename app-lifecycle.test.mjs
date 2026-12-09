import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';

async function until(read){
 const deadline=Date.now()+10000;
 do{
  const value=await read();
  if(value)return value;
  await delay(25);
 }while(Date.now()<deadline);
 throw Error('Timed out waiting for OCC lifecycle');
}
function processExists(pid){
 try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}
}
async function setup(t,{supervised,marketFixture=''}){
 const dir=mkdtempSync(join(tmpdir(),'occ shutdown '));
 const socket=createServer();
 socket.listen(0,'127.0.0.1');
 await once(socket,'listening');
 const port=socket.address().port;
 await new Promise(resolve=>socket.close(resolve));
 const url='http://127.0.0.1:'+port;
 // A disconnected tab must not abandon a submitted operation halfway through.
 // Block the exchange method locally, even if this test runs on a connected PC.
 const fixture=join(dir,'offline.mjs');
 writeFileSync(fixture,`
  import {BrowserFutures} from ${JSON.stringify(new URL('./futures-browser-service.mjs',import.meta.url).href)};
  import {appendFileSync,existsSync,writeFileSync} from 'node:fs';
  import {join} from 'node:path';
  import {setTimeout as delay} from 'node:timers/promises';
  const dir=process.env.DATA_DIR;
  appendFileSync(join(dir,'processes'),process.pid+'\\n');
  process.on('exit',code=>writeFileSync(join(dir,'exit-'+process.pid),String(code)));
  globalThis.fetch=async()=>{throw Error('Offline lifecycle fixture');};
  ${marketFixture}
  BrowserFutures.prototype.manualMarketExit=async function(){
   writeFileSync(join(dir,'started'),'');
   while(!existsSync(join(dir,'release')))await delay(10);
   writeFileSync(join(dir,'finished'),'');
   return {ok:true};
  };
 `);
 const intent=JSON.stringify({phase:'LIMIT_PENDING',symbol:'BTCUSDT',orderId:'123',clientId:'fixture'});
 writeFileSync(join(dir,'futures-live-intent.json'),intent);
 const child=spawn(process.execPath,['--import',pathToFileURL(fixture).href,fileURLToPath(new URL('./server.mjs',import.meta.url))],{
  env:{...process.env,OCC_SUPERVISED:supervised?'1':'0',PORT:String(port),DATA_DIR:dir},stdio:'ignore'
 });
 const exit=once(child,'exit');
 t.after(async()=>{
  writeFileSync(join(dir,'release'),'');
  // Cover a failing assertion after an unmanaged restart as well.
  const file=join(dir,'processes');
  const pids=new Set([child.pid,...(existsSync(file)?readFileSync(file,'utf8').trim().split('\n').map(Number):[])]);
  for(const pid of pids){
   if(pid&&!existsSync(join(dir,'exit-'+pid)))try{process.kill(pid,'SIGTERM');}catch{}
  }
  await exit;
  if(process.platform==='win32')await until(()=>[...pids].every(pid=>!pid||!processExists(pid)));
  rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50});
 });
 const status=async()=>{
  try{
   const res=await fetch(url+'/api/app/status');
   if(res.ok)return res.json();
  }catch{}
  return null;
 };
 const post=(path,token,options={})=>fetch(url+path,{
  method:'POST',headers:{origin:url,'x-occ-local':'1','x-occ-lifecycle':token,'content-type':'application/json',...options.headers},
  body:'{}',signal:options.signal
 });
 const first=await until(status);
 return {dir,url,child,exit,status,post,first,intent};
}

test('Historical chart preserves raw tick and replaces a pre-close REST snapshot with the actual final candle',async t=>{
 const quarter=900000,hour4=16*quarter,boundary=120000*hour4;
 const {dir,url}=await setup(t,{supervised:true,marketFixture:`
  const boundary=${boundary},quarter=${quarter};
  Date.now=()=>existsSync(join(dir,'after-close'))?boundary+20:boundary-20;
  globalThis.fetch=async input=>{
   const url=new URL(input);
   let result;
   if(url.pathname.endsWith('/exchangeInfo')){
    result={symbols:[{symbol:'BTCUSDT',filters:[{filterType:'PRICE_FILTER',tickSize:'0.10000000'}]}]};
   }else if(url.pathname.endsWith('/klines')){
    const p=url.searchParams,period=p.get('interval')==='4h'?quarter*16:quarter;
    const start=Number(p.get('startTime')),end=Number(p.get('endTime'));
    result=[];
    for(let time=Math.ceil(start/period)*period;time<=end;time+=period){
     const last=time===boundary-quarter&&period===quarter;
     const close=last?(Date.now()<boundary?9999:106):100;
     result.push([time,'100',String(Math.max(100,close)),'100',String(close),'1',time+period-1]);
    }
   }else{throw Error('Only public chart data is available');}
   return {ok:true,json:async()=>result};
  };
 `});
 const read=async()=>{
  const res=await fetch(url+'/api/binance/occ-chart-compare?days=1&symbol=BTCUSDT');
  assert.equal(res.status,200);return res.json();
 };
 const before=await read();
 assert.equal(before.tickSize,'0.10000000');
 assert.ok(before.candles.every(b=>b.time<boundary-quarter));
 writeFileSync(join(dir,'after-close'),'');
 const after=await read();
 assert.equal(after.candles.at(-1).time,boundary-quarter);
 assert.equal(after.candles.at(-1).close,106);
 assert.equal(after.candles.some(b=>b.close===9999),false);
 const live=await (await fetch(url+'/api/unified/chart-live?symbol=BTCUSDT')).json();
 const seconds=await (await fetch(url+'/api/unified/second-candles?symbol=BTCUSDT')).json();
 for(const snapshot of [live,seconds]){
  assert.equal(snapshot.tickSize,after.tickSize);
  assert.equal(snapshot.live,false);
  assert.equal(snapshot.lastPrice,null);
 }
});

test('supervised restart authenticates the request and holds the data lock until a disconnected client’s operation finishes',{timeout:20000},async t=>{
 const {dir,url,child,exit,status,post,first,intent}=await setup(t,{supervised:true});
 assert.equal(first.app,'occ-futures');
 assert.equal(first.state,'running');
 assert.equal((await fetch(url+'/api/app/status',{headers:{origin:'https://example.test'}})).status,403);
 // A failed public chart request from the newly opened window must leave the lifecycle controls available.
 const chart=await fetch(url+'/api/binance/occ-chart-compare?days=1&symbol=BTCUSDT');
 assert.equal(chart.status,503);
 assert.equal((await status()).instanceId,first.instanceId);
 // An open price stream must serve the cached feed offline and must not hold up restart.
 const price=await fetch(url+'/api/unified/quote?symbol=BTCUSDT');
 assert.equal(price.status,200);
 const snapshot=await price.json();
 assert.equal(snapshot.symbol,'BTCUSDT');assert.equal(snapshot.price,null);
 const seconds=await fetch(url+'/api/unified/second-candles?symbol=BTCUSDT&since=1');
 assert.equal(seconds.status,200);
 const history=await seconds.json();
 assert.deepEqual(history.candles,[]);assert.equal(history.earliestTime,null);
 assert.equal(history.live,false);assert.ok(Number.isInteger(history.serverTime));
 const chartLiveResponse=await fetch(url+'/api/unified/chart-live?symbol=BTCUSDT');
 assert.equal(chartLiveResponse.status,200);
 const chartLive=await chartLiveResponse.json();
 assert.equal(chartLive.symbol,'BTCUSDT');assert.equal(chartLive.live,false);
 for(const name of ['lastPrice','lastExchangeAt','tickSize','candle','closedCandle'])assert.equal(chartLive[name],null);
 assert.ok(Math.abs(chartLive.serverTime/1000-history.serverTime)<5);
 assert.equal((await fetch(url+'/api/unified/chart-live?symbol=UNKNOWNUSDT')).status,409);
 assert.equal((await fetch(url+'/api/unified/second-candles?symbol=BTCUSDT&since=oops')).status,409);
 const comparison=await fetch(url+'/api/entry-comparison');
 assert.equal(comparison.status,200);
 const observations=await comparison.json();
 assert.equal(observations.days,1);assert.equal(observations.total,0);
 assert.deepEqual(observations.symbols,['BTCUSDT']);assert.deepEqual(observations.liveSymbols,[]);
 assert.equal(observations.summary.confirmationRate,null);
 assert.equal((await fetch(url+'/api/entry-comparison?days=-1')).status,400);
 assert.equal((await fetch(url+'/api/entry-comparison?symbol=bad')).status,400);
 assert.equal((await fetch(url+'/api/entry-comparison',{method:'POST'})).status,405);
 const stream=await fetch(url+'/api/unified/quote-stream?symbol=BTCUSDT');
 assert.match(stream.headers.get('content-type'),/text\/event-stream/);
 const reader=stream.body.getReader();
 const frame=new TextDecoder().decode((await reader.read()).value);
 assert.equal(JSON.parse(frame.split('\n')[0].slice(6)).lastPrice,null);
 const path='/control/app/restart';
 for(const options of [{origin:'https://example.test'},{'x-occ-local':'0'},{'x-occ-lifecycle':'stale'}]){
  assert.equal((await post(path,first.token,{headers:options})).status,403);
 }
 const controller=new AbortController();
 const mutation=post('/control/live/manual-exit',first.token,{signal:controller.signal}).catch(()=>{});
 await until(()=>existsSync(join(dir,'started')));
 controller.abort();await mutation;
 const accepted=await post(path,first.token);
 assert.equal(accepted.status,202);
 assert.deepEqual(await accepted.json(),{app:'occ-futures',instanceId:first.instanceId,state:'restarting'});
 await delay(150);
 const draining=await status();
 assert.equal(draining.instanceId,first.instanceId);
 assert.equal(draining.state,'restarting');
 assert.equal((await post('/control/app/stop',first.token)).status,409);
 assert.equal((await post('/control/live/manual-exit',first.token)).status,409);
 assert.equal(child.exitCode,null);
 const lock=new DatabaseSync(join(dir,'runner-lock.sqlite'));
 try{assert.throws(()=>lock.exec('BEGIN EXCLUSIVE'),/locked/);}finally{lock.close();}
 writeFileSync(join(dir,'release'),'');
 assert.deepEqual(await exit,[75,null]);
 while(!(await reader.read()).done){}
 assert.ok(existsSync(join(dir,'finished')));
 assert.equal(readFileSync(join(dir,'futures-live-intent.json'),'utf8'),intent);
 const released=new DatabaseSync(join(dir,'runner-lock.sqlite'));
 try{released.exec('BEGIN EXCLUSIVE; ROLLBACK');}finally{released.close();}
});

test('direct node restart creates a new instance with AUTO OFF and rejects the old stop token',{timeout:20000},async t=>{
 const {dir,url,exit,status,post,first,intent}=await setup(t,{supervised:false});
 const restarted=await post('/control/app/restart',first.token);
 assert.equal(restarted.status,202);
 assert.deepEqual(await exit,[0,null]);
 const next=await until(async()=>{
  const current=await status();
  if(current?.state==='running'&&current.instanceId!==first.instanceId)return current;
 });
 assert.notEqual(next.token,first.token);
 assert.equal((await post('/control/app/stop',first.token)).status,403);
 const trading=await (await fetch(url+'/api/unified/status')).json();
 assert.equal(trading.armedCount,0);
 assert.equal(trading.rows[0].pendingLimit.orderId,'123');
 assert.equal((await post('/control/app/stop',next.token)).status,202);
 const pids=readFileSync(join(dir,'processes'),'utf8').trim().split('\n');
 assert.equal(pids.length,2);
 const stopped=join(dir,'exit-'+pids[1]);
 await until(()=>existsSync(stopped));
 assert.equal(readFileSync(stopped,'utf8'),'0');
 assert.equal(await status(),null);
 assert.equal(readFileSync(join(dir,'futures-live-intent.json'),'utf8'),intent);
});
