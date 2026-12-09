import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const html=readFileSync(new URL('../OCC_COMPARE.html',import.meta.url),'utf8');
const interaction=html.slice(html.indexOf('const chartPointers='),html.indexOf('function draw(canvas,kind)'));
function chart() {
 const calls=[],guides=[],clicks=[],descriptions=[];
 function context(){
  return {
   measureText:text=>({width:text.length*6}),
   drawImage:(...args)=>calls.push(['restore',...args]),
   setLineDash:parts=>calls.push(['dash',...parts]),
   fillText:(...args)=>calls.push(['text',...args]),
   fillRect:(...args)=>calls.push(['badge',...args]),
   save(){},restore(){},
  };
 }
 const ctx=context();
 const canvas={width:600,height:300,clientWidth:300,clientHeight:150,offsetWidth:304,offsetHeight:154,
  clientLeft:2,clientTop:2,style:{},getBoundingClientRect:()=>({left:30,top:20,width:456,height:231})};
 const bounds={lo:1,hi:2,left:10,right:250,top:12,bottom:118,width:300,height:150};
 let pending=false;
 const env={document:{createElement:()=>({getContext:context})},formatChartPrice:value=>value.toFixed(4),
  priceAtY:(pixel,lo,hi,top,bottom)=>hi-(pixel-top)*(hi-lo)/(bottom-top),
  colors:{up:'#0bb785',down:'#f25a65',text:'#9eb7cf'},M15:900000,
  line:(ctx,points,color)=>calls.push(['line',points,color]),
  placeChartPriceGuide:price=>{if(!pending)return false;pending=false;guides.push(price);return true;},
  ctx,canvas,bounds,
  snap:mx=>({x:mx,time:mx,label:'09:00:03'}),describe:(point,pos)=>descriptions.push([point,pos]),
  clear:()=>descriptions.push(null),click:position=>clicks.push(position)};
 runInNewContext(interaction,env);
 const run=code=>runInNewContext(code,env);
 const install=()=>run('installCrosshair(canvas,ctx,bounds,snap,describe,clear,click)');
 const at=(x,y)=>({clientX:30+1.5*(x+2),clientY:20+1.5*(y+2),pointerType:'mouse'});
 return {canvas,at,calls,guides,clicks,descriptions,run,install,pin:()=>{pending=true;}};
}
test('crosshair maps borders, CSS scaling and a 2× canvas to plot prices and labeled dashed guides',()=>{
 const c=chart();c.install();
 c.canvas.onpointermove(c.at(70,65));
 const current=c.descriptions.at(-1)[1];assert.equal(current.x,70);assert.equal(current.y,65);
 assert.ok(c.calls.some(row=>row[0]==='line'&&row[1][0][0]===70&&row[1][1][1]===118));
 assert.ok(c.calls.some(row=>row[0]==='line'&&row[1][0][1]===65&&row[1][1][0]===250));
 assert.ok(c.calls.some(row=>row[0]==='text'&&row[1]==='1.5000'));
 assert.ok(c.calls.some(row=>row[0]==='text'&&row[1]==='09:00:03'));
 c.canvas.onpointermove(c.at(71,65));assert.ok(c.calls.some(row=>row[0]==='restore'&&row[3]===0&&row[4]===300));
 c.install();assert.equal(c.descriptions.at(-1)[1].x,71,'redraw retains pointer');
 c.canvas.onpointerleave({pointerType:'mouse'});assert.equal(c.descriptions.at(-1),null);
 c.canvas.onpointerdown({...c.at(80,60),pointerType:'touch'});c.canvas.onpointerleave({pointerType:'touch'});
 assert.equal(c.descriptions.at(-1)[1].x,80);
 c.canvas.onpointercancel();assert.equal(c.descriptions.at(-1),null);
});
test('in-plot clicks can place one guide, while ordinary marker selection uses the same coordinates',()=>{
 const c=chart();c.install();c.pin();
 c.canvas.onclick(c.at(275,65));assert.equal(c.guides.length,0);
 c.canvas.onclick(c.at(70,65));assert.deepEqual(c.guides,[1.5]);assert.equal(c.clicks.length,0);
 c.canvas.onclick(c.at(70,65));assert.equal(c.clicks[0].x,70);assert.equal(c.clicks[0].y,65);
 c.canvas.onpointermove(c.at(70,65));c.run('clearPointer(canvas)');
 assert.equal(c.canvas.onclick,null);assert.equal(c.canvas.onpointermove,null);
});
test('latest trade and close labels distinguish live and fallback, and intraday time ticks are distinct',()=>{
 const c=chart();
 c.run('drawQuoteGuide(ctx,bounds,1.6287,50,1.2,true);drawQuoteGuide(ctx,bounds,1.6,55,1.4,false);drawQuoteGuide(ctx,bounds,3,-10,2,true)');
 const labels=c.calls.filter(r=>r[0]==='text').map(r=>r[1]);
 assert.deepEqual(labels,['Last','1.6287','Close','1.6000']);assert.ok(c.calls.some(r=>r[0]==='dash'&&r[1]===4&&r[2]===3));
 c.calls.length=0;
 c.run('const start=Date.UTC(2026,11,9,16),end=start+8*900000;drawM15TimeAxis(ctx,Array(9),start,end,t=>(t-start)/900000*80,0,720,200)');
 const times=c.calls.filter(r=>r[0]==='text').map(r=>r[1]);
 assert.equal(new Set(times).size,times.length);assert.ok(times.includes('23:00'));assert.ok(times.some(text=>/^10\D12$/.test(text)));
});
