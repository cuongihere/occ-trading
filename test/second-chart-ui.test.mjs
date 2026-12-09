import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const html=readFileSync(new URL('../OCC_COMPARE.html',import.meta.url),'utf8');
const script=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
const dashboard=readFileSync(new URL('../BINANCE_UI_PREVIEW.html',import.meta.url),'utf8');
const intervalKey='occ.chart.interval';
const tick=()=>new Promise(done=>setImmediate(done));

function chart(search,saved){
 const requests=[],nodes=new Map(),timers=new Map(),visibility={},windowEvents={};
 const storage=new Map([[intervalKey,saved]]);
 const context2d=new Proxy({measureText:text=>({width:text.length*7})},{get:(o,key)=>o[key]??(()=>{})});
 const el=id=>{
  if(!nodes.has(id))nodes.set(id,{value:id==='bars'?'1':'',textContent:'',clientWidth:640,clientHeight:320,
   classList:{toggle(){},remove(){},contains(){return false;},add(){}},addEventListener(){},
   getContext:()=>context2d,replaceChildren(){},append(){},getBoundingClientRect:()=>({left:0})});
  return nodes.get(id);
 };
 const document={documentElement:el('html'),hidden:false,getElementById:el,querySelector:el,
  createElement:()=>el(Symbol()),addEventListener:(name,fn)=>{visibility[name]=fn;}};
 let number=0;
 const ctx={document,location:{search},window:{addEventListener:(name,fn)=>{windowEvents[name]=fn;}},
  URLSearchParams,AbortController,localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
  fetch:(url,opts)=>new Promise(resolve=>requests.push({url,opts,reply:data=>resolve({ok:true,json:async()=>data})})),
  setTimeout:()=>++number,clearTimeout(){},setInterval:(fn,ms)=>{timers.set(++number,{fn,ms});return number;},
  clearInterval:id=>timers.delete(id)};
 runInNewContext(script,ctx);
 const mode=v=>{el('chartInterval').value=v;el('chartInterval').onchange();};
 const poll=()=>[...timers.values()].find(t=>t.ms===1000)?.fn();
 return {el,requests,visibility,document,storage,poll,mode,read:expr=>runInNewContext(expr,ctx)};
}

test('Chart opens in 1-day M15 by default and both dashboard and expanded views can switch while history is pending',async()=>{
 for(const query of ['?view=real&embed=1&dashboard=1&symbol=NEARUSDT','?view=real&symbol=NEARUSDT']){
  const c=chart(query);
  assert.equal(c.el('chartInterval').value,'15m');
  assert.equal(c.el('bars').value,'1');
  assert.match(c.requests[0].url,/occ-chart-compare\?days=7&symbol=NEARUSDT/);
  c.mode('1s');
  assert.equal(c.requests[1].url,'/api/unified/second-candles?symbol=NEARUSDT');
  assert.equal(c.storage.get(intervalKey),'1s');
  const bar={time:1000,open:.1,high:.1,low:.1,close:.1};
  c.requests[1].reply({symbol:'NEARUSDT',serverTime:1001,state:'live',live:true,earliestTime:1000,candles:[bar]});
  await tick();
  assert.equal(c.el('secondStatus').textContent,'Trực tiếp');
  assert.match(c.el('secondOHLC').textContent,/C 0\.1$/);
  c.poll();assert.match(c.requests.at(-1).url,/symbol=NEARUSDT&since=990$/);
  c.requests.at(-1).reply({symbol:'NEARUSDT',serverTime:1003,state:'live',live:true,earliestTime:1000,
   candles:[{...bar,high:.2,close:.2},{...bar,time:1003}]});
  await tick();
  assert.deepEqual(Array.from(c.read('secondBars'),b=>b.time),[1000,1003]);
  assert.equal(c.read('secondBars[0].close'),.2);
  c.poll();const pending=c.requests.at(-1);
  c.mode('15m');assert.equal(pending.opts.signal.aborted,true);
  pending.reply({symbol:'NEARUSDT',serverTime:2001,earliestTime:null,candles:[]});await tick();
  assert.equal(c.read('secondEnd'),1003);
 }
});

test('Chart remembers 1s, pauses hidden requests and rejects wrong-symbol or out-of-window candles',async()=>{
 const c=chart('?embed=1&view=real&symbol=BTCUSDT','1s');
 assert.equal(c.requests.length,1);
 assert.match(c.requests[0].url,/second-candles\?symbol=BTCUSDT$/);
 c.document.hidden=true;c.visibility.visibilitychange();
 assert.equal(c.requests[0].opts.signal.aborted,true);
 c.poll();assert.equal(c.requests.length,1);
 c.document.hidden=false;c.visibility.visibilitychange();
 c.requests.at(-1).reply({symbol:'XAUUSDT',serverTime:1500,earliestTime:null,candles:[]});await tick();
 assert.equal(c.el('secondStatus').textContent,'Chưa đọc được nến');
 c.poll();const bar={open:1,high:1,low:1,close:1};
 c.requests.at(-1).reply({symbol:'BTCUSDT',state:'reconnecting',live:false,serverTime:1500,earliestTime:1000,
  candles:[{...bar,time:1000},{...bar,time:1501}]});await tick();
 assert.equal(c.read('secondBars.length'),0);assert.equal(c.el('secondStatus').textContent,'Luồng giá gián đoạn');
 assert.match(dashboard,/altHistoryChart'\)\.href='\/occ-compare\?view=real&history=1&symbol='/);
 const history=chart('?view=real&history=1&symbol=XAUUSDT','1s');
 assert.equal(history.el('chartInterval').value,'15m');assert.equal(history.storage.get(intervalKey),'1s');
});
