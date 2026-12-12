import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {EntryComparison} from '../entry-comparison.mjs';
import {M15} from '../occ-signal-engine.mjs';

const html = readFileSync(new URL('../BINANCE_UI_PREVIEW.html',import.meta.url),'utf8');
const script = html.match(/<script id="entryComparisonControls">([\s\S]*?)<\/script>/)[1];
const turn = () => new Promise(resolve=>setImmediate(resolve));
const start = 1796788800000;
const sample={
  symbol:'BTCUSDT',barTime:start,side:'LONG',triggerPrice:90,
  earlyTime:start+334000,earlyPrice:99.7838,confirmedTime:start+M15,confirmedPrice:100,
  leadMs:566000,improvementBps:21.62,status:'CONFIRMED',
};
const screenshotSummary={matched:7,withdrawn:9,confirmedOnly:1,pending:1,incomplete:1,
  confirmationRate:43.75,averageImprovementBps:21.62,averageLeadMs:566000};
function report(overrides={}) {
  return {
    rows:[sample],page:1,pageSize:50,total:19,updatedAt:1796789800000,
    symbols:['BTCUSDT','NEARUSDT'],liveSymbols:['BTCUSDT'],summary:{...screenshotSummary},
    ...overrides,
  };
}
function workbench() {
  class Element {
    nodeType=1;childNodes=[];attributes=new Map();dataset={};classes=new Set();options=[];
    classList={add:(...classes)=>classes.forEach(c=>this.classes.add(c)),
      remove:(...classes)=>classes.forEach(c=>this.classes.delete(c)),
      toggle:(c,on)=>on?this.classes.add(c):this.classes.delete(c)};
    get children(){return this.childNodes.filter(node=>node.nodeType===1);}
    get textContent(){return this.childNodes.map(node=>node.textContent).join('');}
    set textContent(value){this.childNodes=[{nodeType:3,textContent:String(value)}];}
    append(node){this.childNodes.push(...(node.fragment?node.childNodes:[node]));}
    replaceChildren(...children){this.childNodes=children.flatMap(c=>c.fragment?c.childNodes:[c]);}
    add(option){this.options.push(option);}
    setAttribute(k,v){this.attributes.set(k,String(v));}
    getAttribute(k){return this.attributes.get(k)??null;}
    removeAttribute(k){this.attributes.delete(k);}
    focus(){this.focused=true;}
    get lastChild(){return this.childNodes.at(-1);}
  }
  const elements=new Map();
  const el=id=>{
    if(!elements.has(id)){
      const at=html.indexOf('id="'+id+'"');
      assert.ok(at>=0,'Rendered element exists: '+id);
      const tag=html.slice(html.lastIndexOf('<',at),html.indexOf('>',at)+1);
      const node=new Element();
      node.hidden=/\shidden(?:\s|>)/.test(tag);
      node.disabled=/\sdisabled(?:\s|>)/.test(tag);
      for(const attr of tag.matchAll(/([\w-]+)="([^"]*)"/g))node.setAttribute(attr[1],attr[2]);
      elements.set(id,node);
    }
    return elements.get(id);
  };
  const requests=[];
  const fetch=(path,options)=>new Promise(resolve=>requests.push({path,options,reply:(data,ok=true)=>resolve({ok,json:async()=>data})}));
  let poll;
  const listeners={};
  const document={getElementById:el,createElement:()=>new Element(),
    createDocumentFragment:()=>Object.assign(new Element(),{fragment:true}),hidden:false,
    addEventListener:(name,fn)=>{listeners[name]=fn;}};
  class Option{constructor(text,value){this.text=text;this.value=value;}}
  el('entrySymbol').value='ALL';el('entryDays').value='1';
  runInNewContext(script,{document,fetch,Option,AbortController,URLSearchParams,setInterval:f=>{poll=f;}});
  return {el,requests,document,poll,listeners};
}
const primaryText=node=>node.childNodes.filter(child=>child.nodeType===3).map(child=>child.textContent).join('');
const details=node=>node.children.map(child=>child.textContent);
async function show(data){
  const app=workbench();
  app.el('entryComparisonTab').onclick();
  app.requests[0].reply(data);await turn();
  return app;
}
function assertReadOnly(requests){
  assert.ok(requests.every(({path,options})=>path.startsWith('/api/entry-comparison?')&&
    !options.method&&!options.body&&options.cache==='no-store'));
}
function confirmed(side,earlyPrice,close=100){
  const rows=[],triggerPrice=side==='LONG'?90:110;
  const observer=new EntryComparison({symbol:'BTCUSDT',onRow:row=>rows.push(row)});
  observer.resume(start);
  observer.trade({symbol:'BTCUSDT',time:start+334000,price:earlyPrice},
    {barTime:start,triggerPrice,previous:side==='LONG'?-1:1});
  observer.close({symbol:'BTCUSDT',time:start,close,closeTime:start+M15-1},
    {symbol:'BTCUSDT',barTime:start,side,triggerPrice});
  assert.equal(rows.at(-1).status,'CONFIRMED');
  return rows.at(-1);
}

test('comparison explains the conditional 7 / 16 sample and converts 21.62 bp into 0.2162 percent',async()=>{
  const {el,requests}=await show(report());
  assert.equal(el('entryMatched').textContent,'7 / 16');
  assert.equal(el('entryWithdrawn').textContent,'9 / 16');
  assert.equal(el('entryRate').textContent,'43,75% được xác nhận');
  assert.equal(el('entryWithdrawnRate').textContent,'56,25% không được xác nhận');
  assert.equal(el('entryAverage').textContent,'+0,2162%');
  assert.equal(el('entryAverageMeaning').textContent,'Vào sớm có giá tốt hơn');
  assert.equal(el('entryAverageSample').textContent,'Trên 7 cặp được M15 xác nhận');
  assert.equal(el('entryLead').textContent,'9 phút 26 giây');
  assert.equal(el('entryLeadSample').textContent,'Trên 7 cặp được M15 xác nhận');
  assert.equal(el('entryCounts').textContent,'Tổng 19 cơ hội · 1 chờ đóng · 1 chỉ có M15 · 1 thiếu dữ liệu');
  assert.equal(el('entryAverage').classes.has('positive'),true);
  assert.equal(el('entryAverage').classes.has('negative'),false);
  assertReadOnly(requests);
});

test('actual LONG and SHORT observations render the correct price advantage, meaning and Vietnam times',async()=>{
  const rows=[confirmed('LONG',99),confirmed('LONG',101),confirmed('SHORT',101),confirmed('SHORT',99),confirmed('LONG',100)];
  const {el}=await show(report({rows,total:5,summary:{matched:5,withdrawn:0,pending:0,confirmedOnly:0,incomplete:0,
    confirmationRate:100,averageImprovementBps:0,averageLeadMs:566000}}));
  assert.equal(el('entryAverage').textContent,'0%');
  assert.equal(el('entryAverageMeaning').textContent,'Chênh lệch trung bình bằng 0');
  assert.equal(el('entryAverage').classes.has('positive'),false);
  assert.equal(el('entryAverage').classes.has('negative'),false);
  const expected=[
    ['LONG','99','+1%','Vào sớm có giá tốt hơn','positive'],
    ['LONG','101','−1%','Chờ M15 có giá tốt hơn','negative'],
    ['SHORT','101','+1%','Vào sớm có giá tốt hơn','positive'],
    ['SHORT','99','−1%','Chờ M15 có giá tốt hơn','negative'],
    ['LONG','100','0%','Giá tham chiếu bằng nhau',null],
  ];
  for(const [index,row] of el('entryRows').children.entries()){
    const [side,early,advantage,meaning,color]=expected[index];
    assert.equal(row.children.length,6);
    assert.equal(primaryText(row.children[0]),'09/12/2026');
    assert.deepEqual(details(row.children[0]),['11:00:00']);
    assert.equal(primaryText(row.children[1]),'BTCUSDT');
    assert.deepEqual(details(row.children[1]),[side]);
    assert.equal(primaryText(row.children[2]),early);
    assert.deepEqual(details(row.children[2]),['11:05:34']);
    assert.equal(primaryText(row.children[3]),'100');
    assert.deepEqual(details(row.children[3]),['11:15:00']);
    assert.equal(primaryText(row.children[4]),advantage);
    assert.deepEqual(details(row.children[4]),[meaning,'Vào sớm hơn 9 phút 26 giây']);
    assert.equal(row.children[4].classes.has('positive'),color==='positive');
    assert.equal(row.children[4].classes.has('negative'),color==='negative');
    assert.equal(row.children[5].textContent,'Được M15 xác nhận');
    assert.equal(row.title,'Ngưỡng OCC · '+(side==='LONG'?'90':'110'));
    assert.ok(row.children.every(cell=>cell.dataset.label));
  }
});

test('withdrawn, pending and incomplete evidence never becomes a price advantage or a loss',async()=>{
  const withoutConfirmed={confirmedPrice:null,confirmedTime:null,improvementBps:null,leadMs:null};
  const rows=[
    {...sample,...withoutConfirmed,status:'WITHDRAWN'},
    {...sample,...withoutConfirmed,status:'PENDING'},
    {...sample,earlyPrice:null,earlyTime:null,improvementBps:null,leadMs:null,status:'CONFIRMED_ONLY'},
    {...sample,improvementBps:null,leadMs:null,status:'INCOMPLETE'},
    // Stale numeric fields do not make an interrupted row a valid comparison.
    {...sample,status:'INCOMPLETE'},
    {...sample,earlyPrice:null},
    {...sample,confirmedPrice:0},
    {...sample,improvementBps:null},
  ];
  const {el}=await show(report({rows,total:rows.length}));
  const rendered=el('entryRows').children;
  const labels=['Không được M15 xác nhận','Chờ M15 đóng','Chỉ có tín hiệu M15','Thiếu dữ liệu','Thiếu dữ liệu'];
  labels.forEach((label,i)=>assert.equal(rendered[i].children[5].textContent,label));
  assert.equal(primaryText(rendered[0].children[3]),'—');
  assert.deepEqual(details(rendered[0].children[3]),['Không có tín hiệu cùng chiều']);
  assert.deepEqual(details(rendered[1].children[3]),['Chờ nến đóng']);
  assert.equal(primaryText(rendered[2].children[2]),'—');
  assert.equal(primaryText(rendered[3].children[2]),'99.7838');
  assert.equal(primaryText(rendered[3].children[3]),'100');
  const reasons=['Không được M15 xác nhận','Chờ M15 đóng','Thiếu giá vào sớm',
    'Dữ liệu gián đoạn · không so sánh','Dữ liệu gián đoạn · không so sánh',
    'Cần đủ hai giá đã xác nhận','Cần đủ hai giá đã xác nhận','Cần đủ hai giá đã xác nhận'];
  for(const [index,row] of rendered.entries()){
    const gain=row.children[4];
    assert.equal(primaryText(gain),'—');
    assert.deepEqual(details(gain),[reasons[index]]);
    assert.equal(gain.classes.has('positive'),false);
    assert.equal(gain.classes.has('negative'),false);
    assert.doesNotMatch(gain.textContent,/tốt hơn|Vào sớm hơn|lỗ|thua/);
  }
});

test('tiny nonzero price differences retain their direction instead of becoming a zero advantage',async()=>{
  for(const [bps,expected,color] of [
    [0.01,'+0,0001%','positive'],
    [-0.000001,'−0,00000001%','negative'],
    [0.00000001,'+<0,00000001%','positive'],
    [-0.00000001,'−<0,00000001%','negative'],
  ]){
    const {el}=await show(report({rows:[{...sample,improvementBps:bps}],
      summary:{...screenshotSummary,averageImprovementBps:bps}}));
    assert.equal(el('entryAverage').textContent,expected);
    assert.equal(el('entryAverage').classes.has(color),true);
    assert.doesNotMatch(el('entryAverageMeaning').textContent,/bằng 0|bằng nhau/);
    const gain=el('entryRows').children[0].children[4];
    assert.equal(primaryText(gain),expected);
    assert.equal(gain.classes.has(color),true);
    assert.doesNotMatch(gain.textContent,/bằng 0|bằng nhau/);
  }
});

test('unpaired samples cannot produce an average or a fabricated confirmation rate',async()=>{
  const {el,requests,poll}=await show(report({rows:[],total:9,summary:{
    matched:0,withdrawn:9,pending:0,confirmedOnly:0,incomplete:0,
    confirmationRate:100,averageImprovementBps:21.62,averageLeadMs:566000,
  }}));
  assert.equal(el('entryMatched').textContent,'0 / 9');
  assert.equal(el('entryWithdrawn').textContent,'9 / 9');
  assert.equal(el('entryRate').textContent,'0% được xác nhận');
  assert.equal(el('entryAverage').textContent,'—');
  assert.equal(el('entryAverageMeaning').textContent,'Cần cặp có đủ hai giá');
  assert.equal(el('entryLead').textContent,'—');
  assert.equal(el('entryAverageSample').textContent,'Trên 0 cặp được M15 xác nhận');
  assert.equal(el('entryLeadSample').textContent,'Trên 0 cặp được M15 xác nhận');
  assert.equal(el('entryAverage').classes.has('positive'),false);
  poll();requests[1].reply(report({rows:[],total:3,summary:{
    matched:0,withdrawn:0,pending:1,confirmedOnly:1,incomplete:1,
    confirmationRate:0,averageImprovementBps:null,averageLeadMs:null,
  }}));await turn();
  assert.equal(el('entryMatched').textContent,'—');
  assert.equal(el('entryWithdrawn').textContent,'—');
  assert.equal(el('entryRate').textContent,'Chưa có tín hiệu sớm kết thúc');
  assert.equal(el('entryWithdrawnRate').textContent,'Chưa có tín hiệu sớm kết thúc');
  assertReadOnly(requests);
});

test('trading stays the default; page and filters request the full selected scope and discard stale responses',async()=>{
  const {el,poll,requests}=workbench();
  assert.equal(el('liveTradeTab').getAttribute('aria-selected'),'true');
  assert.equal(el('entryComparisonPanel').hidden,true);
  poll();assert.equal(requests.length,0);
  el('entryComparisonTab').onclick();
  assert.equal(requests[0].path,'/api/entry-comparison?symbol=ALL&days=1&page=1');
  assert.equal(el('liveTradePanel').hidden,true);
  requests[0].reply(report({total:57}));await turn();
  assert.equal(el('entryPage').textContent,'Trang 1 / 2');
  el('entryNext').onclick();
  assert.equal(requests[1].path,'/api/entry-comparison?symbol=ALL&days=1&page=2');
  assert.equal(el('entryAverage').textContent,'—');
  assert.equal(el('entryAverageMeaning').textContent,'');
  assert.equal(el('entryAverageSample').textContent,'');
  assert.equal(el('entryLeadSample').textContent,'');
  assert.equal(el('entryAverage').classes.has('positive'),false);
  const withdrawn={...sample,status:'WITHDRAWN',confirmedTime:null,confirmedPrice:null,improvementBps:null,leadMs:null};
  requests[1].reply(report({rows:[withdrawn],total:57,page:2}));await turn();
  assert.equal(el('entryPage').textContent,'Trang 2 / 2');
  // Page 2 contains no pair, but its cards still show the whole filtered sample.
  assert.equal(el('entryMatched').textContent,'7 / 16');
  assert.equal(el('entryAverage').textContent,'+0,2162%');
  assert.equal(el('entryNext').disabled,true);
  el('entryPrev').onclick();assert.equal(requests[2].path,'/api/entry-comparison?symbol=ALL&days=1&page=1');
  el('entrySymbol').value='NEARUSDT';el('entrySymbol').onchange();
  assert.equal(requests[2].options.signal.aborted,true);
  assert.equal(requests[3].path,'/api/entry-comparison?symbol=NEARUSDT&days=1&page=1');
  requests[3].reply(report({rows:[],total:0}));await turn();
  requests[2].reply(report());await turn();
  assert.match(el('entryRows').textContent,/Chưa ghi nhận/);
  assert.match(el('entryFeed').textContent,/chờ luồng giá NEARUSDT/);
  assert.equal(el('entryNext').disabled,true);
  el('entryDays').value='30';el('entryDays').onchange();
  assert.equal(requests[4].path,'/api/entry-comparison?symbol=NEARUSDT&days=30&page=1');
  requests[4].reply(report({rows:[],total:0}));await turn();
  assert.deepEqual(el('entrySymbol').options.map(o=>o.value),['BTCUSDT','NEARUSDT']);
  assertReadOnly(requests);
});

test('comparison recovers from read errors; hidden tabs abort work and never send trade requests',async()=>{
  const {el,poll,requests,document,listeners}=workbench();
  el('entryComparisonTab').onclick();
  requests[0].reply({error:'SQLite'},false);await turn();
  assert.match(el('entryRows').textContent,/Chưa tải được/);
  assert.equal(el('entryRows').children[0].children[0].colSpan,6);
  assert.match(el('entryFeed').textContent,/SQLite/);
  poll();requests[1].reply(report());await turn();
  assert.equal(el('entryRows').children[0].children[5].textContent,'Được M15 xác nhận');
  assert.equal(el('entryFeed').classes.has('negative'),false);
  el('entryDays').value='7';el('entryDays').onchange();
  assert.equal(requests[2].path,'/api/entry-comparison?symbol=ALL&days=7&page=1');
  document.hidden=true;listeners.visibilitychange();poll();
  assert.equal(requests[2].options.signal.aborted,true);assert.equal(requests.length,3);
  document.hidden=false;listeners.visibilitychange();assert.equal(requests.length,4);
  el('entryComparisonTab').onkeydown({key:'Home',preventDefault(){}});
  poll();assert.equal(requests[3].options.signal.aborted,true);assert.equal(requests.length,4);
  assert.equal(el('liveTradePanel').hidden,false);assert.equal(el('liveTradeTab').focused,true);
  assertReadOnly(requests);
});

test('Square has its own workspace and cancels comparison reads without trade calls',async()=>{
 const {el,requests,poll}=workbench();el('entryComparisonTab').onclick();
 el('squareTab').onclick();assert.equal(el('liveTradePanel').hidden,true);assert.equal(el('entryComparisonPanel').hidden,true);assert.equal(el('squarePanel').hidden,false);
 assert.equal(requests[0].options.signal.aborted,true);poll();assert.equal(requests.length,1);
 el('squareTab').onkeydown({key:'Home',preventDefault(){}});assert.equal(el('squarePanel').hidden,true);assert.equal(el('liveTradePanel').hidden,false);assertReadOnly(requests);
});
