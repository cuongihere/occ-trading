import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext, runInContext} from 'node:vm';

const html = readFileSync(new URL('../OCC_COMPARE.html', import.meta.url), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
function chart(symbol, tickSize, price, next) {
 const nodes = new Map(), labels = new Map();
 function node(id) {
  if (!nodes.has(id)) {
   labels.set(id, []);
   const context = new Proxy({
    measureText: s => ({width: s.length * 7}),
    fillText: (text, x) => labels.get(id).push({text, x}),
   }, {get: (o,k) => o[k] ?? (()=>{})});
   nodes.set(id, {clientWidth:720, clientHeight:380, style:{}, value:'1',
    getContext:()=>context, classList:{contains:()=>false, toggle(){}, add(){}, remove(){}},
    addEventListener(){}, setAttribute(){}, append(){}, replaceChildren(){},
    getBoundingClientRect:()=>({left:0,top:0,width:720,height:380}),
   });
  }
  return nodes.get(id);
 }
 const data = [{time:900000,open:price,high:next,low:price,close:next},
  {time:1800000,open:next,high:next,low:price,close:price}];
 const sandbox = createContext({document:{getElementById:node,querySelector:node,
  createElement:()=>node(Symbol()),documentElement:node('html'),addEventListener(){}},
  localStorage:{getItem:()=>null},window:{addEventListener(){}},
  location:{search:'?symbol='+symbol},URLSearchParams,data,tickSize});
 runInContext(script.slice(0,script.lastIndexOf('\ninitializeChartInterval();')), sandbox);
 const run = code => runInContext(code,sandbox);
 run(`observeChartPrecision(tickSize,data);
  state={candles:data,series:[],signals:[],fills:[],settings:{}};
  drawAll();
  secondsMode=true; secondEnd=1800; secondBars=data.map((b,i)=>({...b,time:secondEnd-1+i}));
  drawSecondChart();`);
 return {labels,run,node};
}

for(const [symbol,tick,low,high,text] of [
 ['NEARUSDT','0.0001000',2.3411,2.3416,'2.3411'],
 ['MEMEUSDT','1e-8',0.00001230,0.00001235,'0.00001230'],
 ['BTCUSDT','0.10000000',60000.1,60001.3,'60,000.1'],
 ['XAUUSDT','0.25000000',3548.25,3549.75,'3,548.25'],
]) {
 test(symbol+' displays distinct tick-aligned axis and OHLC on both M15 charts and 1s',()=>{
  const c=chart(symbol,tick,low,high);
  assert.equal(c.run('formatChartPrice(data.at(-1).close)'),text);
  for(const id of ['reference','execution','secondChart']) {
   const axis=c.labels.get(id).filter(({text,x})=>x>580&&/^\d[\d,.]*$/.test(text));
   assert.ok(axis.length>=2,id+' axis must have multiple numeric labels');
   // Ignore the Close badge, which legitimately repeats a price-axis label.
   const prices=axis.slice(0,-1).map(({text})=>Number(text.replaceAll(',','')));
   assert.ok(prices.length>=2,id+' axis has no range');
   assert.equal(new Set(prices).size,prices.length,id+' axis repeated a rounded value');
   assert.ok(prices.every(p=>Math.abs(p/+tick-Math.round(p/+tick))<1e-6),id+' grid does not follow tickSize');
  }
  assert.ok(c.node('secondOHLC').textContent.includes('C '+text));
  assert.ok(c.node('execHover').textContent.includes('C '+text));
 });
}
test('flat candles retain usable price coordinates, and offline charts keep observed decimals',()=>{
 const c=chart('NEARUSDT',null,0.0184512,0.0184512);
 assert.equal(c.run('formatChartPrice(data[0].close)'), '0.0184512');
 const {lo,hi,ticks}=c.run('chartPriceScale(data[0].low,data[0].high,6)');
 assert.ok(hi>lo&&lo>0);
 assert.ok(ticks.length>=2&&new Set(Array.from(ticks)).size===ticks.length);
 c.run('setChartTickSize("0.025"); setChartTickSize(null)');
 assert.equal(c.run('formatChartPrice(2.25)'),'2.250');
 assert.ok(Math.abs(c.run('priceAtY(57,2,3,0,100)')-2.425)<1e-12);
});
