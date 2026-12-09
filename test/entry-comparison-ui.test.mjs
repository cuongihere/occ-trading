import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const html = readFileSync(new URL('../BINANCE_UI_PREVIEW.html',import.meta.url),'utf8');
const script = html.match(/<script id="entryComparisonControls">([\s\S]*?)<\/script>/)[1];
const turn = () => new Promise(resolve=>setImmediate(resolve));
const sample={
  symbol:'BTCUSDT',barTime:1796788800000,side:'LONG',triggerPrice:95100,
  earlyTime:1796789100000,earlyPrice:95100.2,confirmedTime:1796789700000,confirmedPrice:95200,
  leadMs:600000,improvementBps:10.48,status:'CONFIRMED',
};
function report(overrides={}) {
  return {
    rows:[sample],page:1,pageSize:50,total:57,updatedAt:1796789800000,
    symbols:['BTCUSDT','NEARUSDT'],liveSymbols:['BTCUSDT'],
    summary:{matched:9,withdrawn:3,confirmedOnly:1,pending:0,incomplete:1,
      confirmationRate:75,averageImprovementBps:10.48,averageLeadMs:600000},
    ...overrides,
  };
}
function workbench() {
  class Element {
    children=[];attributes=new Map();dataset={};classes=new Set();options=[];textContent='';
    classList={add:(...classes)=>classes.forEach(c=>this.classes.add(c)),remove:c=>this.classes.delete(c),
      toggle:(c,on)=>on?this.classes.add(c):this.classes.delete(c)};
    append(node){this.children.push(node);}
    replaceChildren(...children){this.children=children.flatMap(c=>c.fragment?c.children:[c]);}
    add(option){this.options.push(option);}
    setAttribute(k,v){this.attributes.set(k,v);}
    getAttribute(k){return this.attributes.get(k);}
    removeAttribute(k){this.attributes.delete(k);}
    focus(){this.focused=true;}
    get lastChild(){return this.children.at(-1);}
  }
  const elements=new Map();
  const el=id=>{
    assert.ok(html.includes('id="'+id+'"'));
    if(!elements.has(id))elements.set(id,new Element());
    return elements.get(id);
  };
  const requests=[];
  const fetch=(path,options)=>new Promise(resolve=>requests.push({path,options,reply:(data,ok=true)=>resolve({ok,json:async()=>data})}));
  let poll;
  const listeners={};
  const document={getElementById:el,createElement:()=>new Element(),
    createDocumentFragment:()=>Object.assign(new Element(),{fragment:true}),hidden:false,
    addEventListener:(name,fn)=>{listeners[name]=fn;}};
  class Option{constructor(text,value){this.value=value;}}
  el('entryComparisonPanel').hidden=true;el('entrySymbol').value='ALL';el('entryDays').value='1';
  el('entryRows').setAttribute('aria-busy','true');
  runInNewContext(script,{document,fetch,Option,AbortController,URLSearchParams,setInterval:f=>{poll=f;}});
  return {el,requests,document,poll,listeners};
}
test('trading is the default tab; comparison displays paired observations, withdrawn rows and aggregate stats',async()=>{
  const {el,poll,requests}=workbench();
  assert.match(html,/<button[^>]+id="liveTradeTab"[^>]+aria-selected="true"/);
  assert.match(html,/<section id="entryComparisonPanel"[^>]+hidden>/);
  poll();assert.equal(requests.length,0);
  el('entryComparisonTab').onclick();
  assert.equal(requests[0].path,'/api/entry-comparison?symbol=ALL&days=1&page=1');
  assert.equal(el('liveTradePanel').hidden,true);
  const withdrawn={...sample,side:'SHORT',status:'WITHDRAWN',confirmedTime:null,confirmedPrice:null,improvementBps:null,leadMs:null};
  requests[0].reply(report({rows:[sample,withdrawn]}));await turn();
  assert.equal(el('entryMatched').textContent,9);
  assert.equal(el('entryRate').textContent,'75%');
  assert.equal(el('entryAverage').textContent,'+10,48 bp');
  assert.equal(el('entryLead').textContent,'10 phút 0 giây');
  const [pair,falseStart]=el('entryRows').children;
  assert.equal(pair.children[4].textContent,'95,200');
  assert.ok(pair.children[5].classes.has('positive'));
  assert.equal(falseStart.children[4].textContent,'—');
  assert.equal(falseStart.children[6].textContent,'Vượt rồi rút lại');
  assert.equal(el('entryPage').textContent,'Trang 1 / 2');
  el('entryNext').onclick();assert.match(requests[1].path,/page=2$/);
  el('entrySymbol').value='NEARUSDT';el('entrySymbol').onchange();
  assert.equal(requests[1].options.signal.aborted,true);
  assert.equal(requests[2].path,'/api/entry-comparison?symbol=NEARUSDT&days=1&page=1');
  requests[2].reply(report({rows:[],total:0}));await turn();
  requests[1].reply(report());await turn();
  assert.match(el('entryRows').children[0].children[0].textContent,/Chưa ghi nhận/);
  assert.match(el('entryFeed').textContent,/chờ luồng giá NEARUSDT/);
  assert.equal(el('entryNext').disabled,true);
});
test('comparison recovers from feed/read errors; hidden tabs abort work and never send trade requests',async()=>{
  const {el,poll,requests,document,listeners}=workbench();
  el('entryComparisonTab').onclick();
  requests[0].reply({error:'SQLite'},false);await turn();
  assert.match(el('entryRows').children[0].children[0].textContent,/Chưa tải được/);
  assert.match(el('entryFeed').textContent,/SQLite/);
  poll();requests[1].reply(report());await turn();
  assert.equal(el('entryRows').children[0].children[6].textContent,'M15 đã xác nhận');
  el('entryDays').value='7';el('entryDays').onchange();assert.match(requests[2].path,/days=7/);
  document.hidden=true;listeners.visibilitychange();poll();
  assert.equal(requests[2].options.signal.aborted,true);assert.equal(requests.length,3);
  document.hidden=false;listeners.visibilitychange();assert.equal(requests.length,4);
  el('entryComparisonTab').onkeydown({key:'Home',preventDefault(){}});
  poll();assert.equal(requests[3].options.signal.aborted,true);assert.equal(requests.length,4);
  assert.equal(el('liveTradePanel').hidden,false);assert.equal(el('liveTradeTab').focused,true);
  assert.ok(requests.every(r=>r.path.startsWith('/api/entry-comparison?')&&!r.options.method));
});
