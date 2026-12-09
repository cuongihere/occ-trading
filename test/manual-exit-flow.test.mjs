import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {BrowserFutures} from '../futures-browser-service.mjs';
import {UnifiedPortfolio} from '../unified-portfolio.mjs';
import {steppedTrade} from '../test-support/step-stop-exchange.mjs';

const page=readFileSync(new URL('../BINANCE_UI_PREVIEW.html',import.meta.url),'utf8');
const tick=()=>new Promise(resolve=>setImmediate(resolve));

// Render the dashboard's normal selected-coin controls against the service's
// real read models. The signed HTTP fixture is the only exchange boundary.
async function dashboard(portfolio,service,role){
 function element(){return {children:[],dataset:{},style:{},textContent:'',checked:false,
  get value(){return this._value??'';},set value(v){this._value=String(v);},
  classList:{add(){},remove(){},toggle(){},contains(){return false;}},
  closest(){return this;},replaceChildren(){this.children=[];},append(...nodes){this.children.push(...nodes);},
  addEventListener(){},setAttribute(){},showModal(){this.open=true;},close(){this.open=false;},
  click(){if(!this.disabled)return this.onclick?.();}};}
 const nodes=new Map([...page.matchAll(/\bid="([\w-]+)"/g)].map(([,id])=>[id,element()]));
 const el=id=>nodes.get(id),requests=[],confirmations=[];
 const reply=(body,ok=true)=>({ok,json:async()=>structuredClone(body)});
 async function fetch(path,options){
  if(path==='/api/binance/live-status')return reply(portfolio.btc.snapshot());
  if(path==='/api/binance/position-analysis')return reply({status:'flat',warnings:[]});
  if(path==='/api/unified/status')return reply(portfolio.status());
  if(path==='/api/unified/position?symbol='+service.symbol)return reply(await service.positionAnalysis());
  if(options?.method==='POST'){
   const data=JSON.parse(options.body);requests.push({path,data});
   assert.equal(path,'/control/unified/manual-exit');
   assert.equal(data.symbol,service.symbol);
   try{return reply({ok:true,result:await service.manualMarketExit(data)});}
   catch(error){return reply({error:error.message},false);}
  }
  return new Promise(()=>{});
 }
 const document={getElementById:el,createElement:element,body:element(),addEventListener(){}};
 runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)[1],{
  document,fetch,setInterval(){},setTimeout(){},clearTimeout(){},
  confirm:message=>{confirmations.push(message);return true;},
  prompt:()=> 'XAC NHAN '+role+' '+service.symbol,alert:message=>{throw Error(message);},
 });
 await tick();
 const card=el('symbolTabs').children.find(item=>item.children[0].textContent===service.symbol);
 assert.ok(card,'The connected NEAR session appears in the actual portfolio payload');
 card.children[0].click();await tick();
 return {el,requests,confirmations};
}

for(const restored of [false,true])for(const role of ['TP3','ALL'])test(
 'NEAR '+role+' click closes the remaining position after TP1/TP2 with '+(restored?'a restored checkpoint':'active management'),async t=>{
 const fx=await steppedTrade(t,{symbol:'NEARUSDT'});
 fx.fillLeg('TP1');await fx.s.monitor();fx.fillLeg('TP2');await fx.s.monitor();
 let service=fx.s;
 if(restored){
  service=new BrowserFutures({dataDir:fx.s.dir,symbol:fx.s.symbol,credentialVault:fx.s.vault,
   transportFactory:()=>fx.api});
  service.api=fx.api;service.environment='production';await service.inspect();
  assert.equal(service.activeProtection,null);assert.ok(service.previousProtection);
 }
 const btc=new BrowserFutures({dataDir:service.dir,credentialVault:service.vault});
 const portfolio=new UnifiedPortfolio({dataDir:service.dir,btc});
 portfolio.rows=[{symbol:service.symbol,selected:false}];portfolio.peers.set(service.symbol,service);
 const analysis=await service.positionAnalysis();
 const row=portfolio.status().rows.find(row=>row.symbol===service.symbol);
 assert.equal(analysis.manual.allowed,true);
 assert.equal(analysis.manual.TP1,null);assert.equal(analysis.manual.TP2,null);
 assert.ok(analysis.manual.TP3);assert.ok(analysis.manual.ALL);
 if(restored)assert.equal(row.protectedPosition,null,'A restored checkpoint has no active projection in status');
 const before=fx.state.calls.length,remaining=analysis.manual.remainingBTC;
 const {el,requests,confirmations}=await dashboard(portfolio,service,role);
 assert.equal(el('altManualTP1').disabled,true);assert.equal(el('altManualTP2').disabled,true);
 assert.equal(el('altManualTP3').disabled,false);assert.equal(el('altManualClose').disabled,false);
 await el(role==='TP3'?'altManualTP3':'altManualClose').click();
 assert.equal(confirmations.length,1,'Every enabled manual exit reaches confirmation');
 assert.equal(requests.length,1,'Every confirmed manual exit sends one request');
 assert.deepEqual(requests[0].data,{symbol:service.symbol,role,confirmation:'XAC NHAN '+role+' '+service.symbol,
  expectedEntryOrderId:analysis.manual.entryOrderId,expectedRemainingBTC:remaining});
 const orders=fx.state.calls.slice(before).filter(c=>c.method==='POST'&&c.path==='/fapi/v1/order');
 assert.equal(orders.length,1);
 assert.equal(orders[0].p.symbol,'NEARUSDT');assert.equal(orders[0].p.reduceOnly,'true');
 assert.equal(Number(orders[0].p.quantity),remaining);
 assert.equal(fx.state.qty,0);assert.equal(fx.state.algos.length,0);
 assert.equal((await service.positionAnalysis()).status,'flat');
 assert.equal(el('altManualTP3').disabled,true);assert.equal(el('altManualClose').disabled,true);
});
