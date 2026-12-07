import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const html=readFileSync(new URL('../BINANCE_UI_PREVIEW.html',import.meta.url),'utf8');
const script=html.match(/<script id="serverLifecycleControls">([\s\S]*?)<\/script>/)[1];
const running={app:'occ-futures',instanceId:'original',state:'running',token:'local-token'};
const response=(status,data)=>({status,ok:status>=200&&status<300,json:async()=>data});
const next=()=>response(200,{...running,instanceId:'new'});
const runningResponse=()=>response(200,running);
const accepted=state=>response(202,{app:running.app,instanceId:running.instanceId,state});
const offline=()=>{throw new TypeError('Failed to fetch');};

function dashboard(transitions,{confirm=true}={}){
 const elements=new Map();
 function getElementById(id){
  assert.ok(html.includes('id="'+id+'"'));
  if(!elements.has(id))elements.set(id,{textContent:'',hidden:id==='serverRetry',addEventListener(){},showModal(){},close(){}});
  return elements.get(id);
 }
 const calls=[],navigation=[];
 let clock=0,fetchNumber=0;
 const fetch=async(path,options)=>{
  calls.push({path,options});
  const step=transitions[Math.min(fetchNumber++,transitions.length-1)];
  return typeof step==='function'?step():step;
 };
 const window={confirm:()=>confirm,close:()=>navigation.push('close'),closed:false,
  location:{reload:()=>navigation.push('reload'),replace:url=>navigation.push(url)}};
 runInNewContext(script,{document:{getElementById},window,fetch,AbortSignal,Blob,TypeError,
  URL:{createObjectURL:()=>'stopped-page'},Date:{now:()=>clock},setTimeout:(callback,ms)=>{clock+=ms;callback();}});
 return {el:getElementById,calls,navigation};
}

test('cancel sends no request and duplicate clicks submit only once',async()=>{
 const cancelled=dashboard([],{confirm:false});
 await cancelled.el('serverStop').onclick();
 assert.equal(cancelled.calls.length,0);

 const app=dashboard([runningResponse,accepted('restarting'),runningResponse,next]);
 const restart=app.el('serverRestart').onclick();
 await app.el('serverRestart').onclick();
 await app.el('serverStop').onclick();
 await restart;
 assert.deepEqual(app.calls.map(r=>r.path),['/api/app/status','/control/app/restart','/api/app/status','/api/app/status']);
 assert.equal(app.calls[1].options.headers['X-OCC-Lifecycle'],running.token);
 assert.equal(app.calls[1].options.headers['X-OCC-Local'],'1');
 assert.deepEqual(app.navigation,['reload']);
});

test('server refusal keeps the dashboard open and exposes the real error',async()=>{
 const app=dashboard([runningResponse,response(409,{error:'Đang xử lý'})]);
 await app.el('serverStop').onclick();
 assert.deepEqual(app.navigation,[]);
 assert.equal(app.el('serverProgress').textContent,'Đang xử lý');
 assert.equal(app.el('serverActions').hidden,false);
});

test('losing an unacknowledged stop response never claims success or closes the tab',async()=>{
 const app=dashboard([runningResponse,offline]);
 await app.el('serverStop').onclick();
 assert.deepEqual(app.navigation,[]);
 assert.match(app.el('serverProgress').textContent,/Chưa xác minh/);
 assert.equal(app.el('serverRetry').hidden,false);
 await app.el('checkServerAgain').onclick();
 assert.equal(app.calls.filter(call=>call.options.method==='POST').length,1);
 assert.deepEqual(app.navigation,[]);
});

test('stop waits during drain and closes only after acceptance and loss of endpoint',async()=>{
 const app=dashboard([runningResponse,accepted('stopping'),offline,response(200,{...running,state:'stopping'}),offline,offline]);
 await app.el('serverStop').onclick();
 assert.equal(app.calls.length,6);
 assert.deepEqual(app.navigation,['close','stopped-page']);
});

test('a failed submission to a still-running instance offers a fresh manual attempt',async()=>{
 const app=dashboard([runningResponse,offline,runningResponse]);
 await app.el('serverStop').onclick();
 assert.equal(app.el('serverActions').hidden,false);
 assert.match(app.el('serverProgress').textContent,/vẫn đang chạy/);
 assert.equal(app.calls.filter(call=>call.options.method==='POST').length,1);
 assert.deepEqual(app.navigation,[]);
});

test('restart recovers a lost POST response only once a different running instance is ready',async()=>{
 const app=dashboard([runningResponse,offline,runningResponse,response(200,{...running,instanceId:'new',state:'stopping'}),next]);
 await app.el('serverRestart').onclick();
 assert.equal(app.calls.length,5);
 assert.deepEqual(app.navigation,['reload']);

 const stalled=dashboard([runningResponse,accepted('restarting'),runningResponse]);
 await stalled.el('serverRestart').onclick();
 assert.deepEqual(stalled.navigation,[]);
 assert.equal(stalled.el('serverRetry').hidden,false);
});
