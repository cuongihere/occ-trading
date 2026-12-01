import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrowserFutures} from './futures-browser-service.mjs';

const entryId='OCCM-0123456789abcd';
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
function fixture(t,{qty=.273,phase='LIMIT_FILLED',entryStatus='FILLED'}={}){
 const dir=mkdtempSync(join(tmpdir(),'occ-emergency-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const service=new BrowserFutures({dataDir:dir,symbol:'XAUUSDT',credentialVault:{exists:()=>false,load:()=>null,save:()=>{},delete:()=>{}}});
 service.environment='production';service.armed=true;service.halted=true;
 service.filters={stepSize:.001,minQty:.001,tickSize:.01};
 service.saveIntent({phase,clientId:entryId,orderId:'26424241958',side:qty<0?'SHORT':'LONG'});
 const calls=[],state={qty,btcQty:.12,algos:[],normal:[],risk:null,postError:null,postWait:null,close:null};
 state.entry={symbol:'XAUUSDT',positionSide:'BOTH',side:qty<0?'SELL':'BUY',type:'LIMIT',
  status:entryStatus,clientOrderId:entryId,orderId:'26424241958',executedQty:String(Math.abs(qty)||.273),origQty:'.273'};
 service.api={
  async get(path,params={}){
   calls.push({method:'GET',path,params});
   if(path==='/fapi/v3/positionRisk')return state.risk?state.risk():[{symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:String(state.qty)}];
   if(path==='/fapi/v2/account')return {positions:[
    {symbol:'BTCUSDT',positionSide:'BOTH',positionAmt:String(state.btcQty)},
    {symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:String(state.qty)}
   ]};
   if(path==='/fapi/v1/order')return state.close&&(params.origClientOrderId===state.close.clientOrderId||String(params.orderId)===String(state.close.orderId))?state.close:state.entry;
   if(path==='/fapi/v1/openAlgoOrders')return state.algos;
   if(path==='/fapi/v1/openOrders')return state.normal;
   throw Error('Unexpected read-only mock request '+path);
  },
  async post(path,params){
   calls.push({method:'POST',path,params});
   if(state.postWait)await state.postWait;
   if(state.postError)throw state.postError;
   assert.equal(path,'/fapi/v1/order');assert.equal(params.symbol,'XAUUSDT');
   assert.equal(params.reduceOnly,'true');
   state.qty=0;
   state.close={symbol:'XAUUSDT',positionSide:'BOTH',side:params.side,type:'MARKET',reduceOnly:true,
    status:'FILLED',executedQty:params.quantity,orderId:'77',clientOrderId:params.newClientOrderId};
   return {...state.close};
  }
 };
 const posts=()=>calls.filter(c=>c.method==='POST');
 const flatClaims=()=>service.events.filter(e=>['EMERGENCY_FLAT','EMERGENCY_CLOSED'].includes(e.type));
 return {service,state,calls,posts,flatClaims,dir};
}

test('A resting LIMIT must not be reported closed merely because no position exists yet',async t=>{
 const {service,state,posts,flatClaims}=fixture(t,{qty:0,phase:'LIMIT_PENDING',entryStatus:'NEW'});
 state.entry.executedQty='0';service.pendingLimit={symbol:'XAUUSDT',clientId:entryId,orderId:'26424241958'};
 await assert.rejects(()=>service.emergencyCloseIfUnprotected(),/LIMIT|entry/i);
 assert.equal(posts().length,0);assert.equal(flatClaims().length,0);
 assert.ok(service.pendingLimit);
});

test('An unresolved LIMIT submission checkpoint also prevents a false FLAT claim before ACK',async t=>{
 const {service,state,posts,flatClaims}=fixture(t,{qty:0,phase:'LIMIT_SENDING',entryStatus:'NEW'});
 state.entry.executedQty='0';
 await assert.rejects(()=>service.emergencyCloseIfUnprotected(),/LIMIT|entry/i);
 assert.equal(posts().length,0);assert.equal(flatClaims().length,0);
});

for(const [label,risk] of [
 ['foreign symbol',[{symbol:'BTCUSDT',positionSide:'BOTH',positionAmt:'.12'}]],
 ['hedge position',[{symbol:'XAUUSDT',positionSide:'LONG',positionAmt:'.273'}]],
 ['missing amount',[{symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:null}]],
 ['duplicate position',[{symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:'.273'},{symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:'0'}]]
]){
 test('Emergency readback rejects '+label+' without claiming FLAT or sending an order',async t=>{
  const {service,state,posts,flatClaims}=fixture(t);state.risk=()=>risk;
  await assert.rejects(()=>service.emergencyCloseIfUnprotected());
  assert.equal(posts().length,0);assert.equal(flatClaims().length,0);
 });
}

test('Empty V3 data cannot prove FLAT when the signed account still contains XAU',async t=>{
 const {service,state,posts,flatClaims}=fixture(t);state.risk=()=>[];
 await assert.rejects(()=>service.emergencyCloseIfUnprotected());
 assert.equal(posts().length,0);assert.equal(flatClaims().length,0);
});

for(const qty of [.273,-.273]){
 test('Emergency close targets only the verified XAU '+(qty>0?'LONG':'SHORT')+' and names XAU in its result',async t=>{
  const {service,state,calls,posts,flatClaims}=fixture(t,{qty});
  await service.emergencyCloseIfUnprotected();
  assert.equal(posts().length,1);
  assert.equal(posts()[0].params.side,qty>0?'SELL':'BUY');
  assert.equal(posts()[0].params.quantity,'0.273');
  assert.equal(posts()[0].params.positionSide,'BOTH');
  assert.equal(posts()[0].params.reduceOnly,'true');
  assert.equal(state.qty,0);assert.equal(state.btcQty,.12);
  for(const c of calls)if(c.params.symbol!==undefined)assert.equal(c.params.symbol,'XAUUSDT');
  assert.equal(flatClaims().length,1);
  assert.match(flatClaims()[0].message,/XAUUSDT/);
  assert.doesNotMatch(flatClaims()[0].message,/BTCUSDT/);
  assert.equal(service.halted,true,'Verification must not silently rearm or unlock trading');
 });
}

test('A genuinely empty XAU position is confirmed against the signed account and labelled with the right symbol',async t=>{
 const {service,state,calls,posts,flatClaims}=fixture(t,{qty:0});state.risk=()=>[];
 await service.emergencyCloseIfUnprotected();
 assert.equal(posts().length,0);
 assert.ok(calls.some(c=>c.path==='/fapi/v2/account'));
 assert.equal(flatClaims().length,1);
 assert.match(flatClaims()[0].message,/XAUUSDT/);
});

test('An exact active exchange STOP is preserved when another protection leg fails',async t=>{
 const {service,state,posts,flatClaims}=fixture(t);
 state.algos=[{symbol:'XAUUSDT',positionSide:'BOTH',clientAlgoId:entryId+'-SL',algoId:'101',
  algoStatus:'NEW',orderType:'STOP_MARKET',side:'SELL',closePosition:true,triggerPrice:'3618.17'}];
 await service.emergencyCloseIfUnprotected();
 assert.equal(posts().length,0);assert.equal(flatClaims().length,0);
 assert.equal(service.events.at(-1).type,'STOP_STILL_ACTIVE');
 assert.equal(state.qty,.273);
});

test('An identically named order for another symbol cannot verify an XAU STOP',async t=>{
 const {service,state,posts}=fixture(t);
 state.algos=[{symbol:'BTCUSDT',positionSide:'BOTH',clientAlgoId:entryId+'-SL',algoStatus:'NEW',
  orderType:'STOP_MARKET',side:'SELL',closePosition:true,triggerPrice:'90000'}];
 await assert.rejects(()=>service.emergencyCloseIfUnprotected());
 assert.equal(posts().length,0);
 assert.equal(service.events.some(e=>e.type==='STOP_STILL_ACTIVE'),false);
});

test('A take-profit sharing the expected client ID cannot masquerade as the emergency STOP',async t=>{
 const {service,state,posts}=fixture(t);
 state.algos=[{symbol:'XAUUSDT',positionSide:'BOTH',clientAlgoId:entryId+'-SL',algoStatus:'NEW',
  orderType:'TAKE_PROFIT_MARKET',side:'SELL',closePosition:true,triggerPrice:'3700'}];
 await service.emergencyCloseIfUnprotected();
 assert.equal(posts().length,1);
 assert.equal(service.events.some(e=>e.type==='STOP_STILL_ACTIVE'),false);
});

test('A partially filled entry that can still grow must be reconciled before a generic emergency close',async t=>{
 const {service,posts,flatClaims}=fixture(t,{entryStatus:'PARTIALLY_FILLED'});
 await assert.rejects(()=>service.emergencyCloseIfUnprotected(),/entry|LIMIT|khớp|chưa/i);
 assert.equal(posts().length,0);assert.equal(flatClaims().length,0);
});

test('A prior emergency-close checkpoint never sends a second reduce-only POST',async t=>{
 const {service,posts}=fixture(t);
 service.saveIntent({phase:'EMERGENCY_CLOSE_SENDING',clientId:entryId,orderId:'26424241958',closeId:'OCCM-aaaaaaaaaaaaaa',qty:.273});
 await assert.rejects(()=>service.emergencyCloseIfUnprotected(),/Emergency|khẩn|đối soát|reconcile/i);
 assert.equal(posts().length,0);
});

test('An unknown emergency outcome remains one POST even if recovery is called again',async t=>{
 const {service,state,posts,dir}=fixture(t);state.postError=Error('Unknown network outcome');
 await assert.rejects(()=>service.emergencyCloseIfUnprotected(),/Unknown/);
 assert.equal(posts().length,1);
 assert.equal(JSON.parse(readFileSync(join(dir,'futures-XAUUSDT-intent.json'),'utf8')).phase,'EMERGENCY_CLOSE_SENDING');
 await assert.rejects(()=>service.emergencyCloseIfUnprotected());
 assert.equal(posts().length,1);
});

test('Concurrent emergency checks share one close operation',async t=>{
 const {service,state,posts}=fixture(t);const release=deferred();state.postWait=release.promise;
 const first=service.emergencyCloseIfUnprotected(),second=service.emergencyCloseIfUnprotected();
 release.resolve();await Promise.all([first,second]);
 assert.equal(posts().length,1);
});

test('A malformed post-close readback never emits a success event',async t=>{
 const {service,state,posts,flatClaims}=fixture(t);
 state.risk=()=>state.qty===0?[{symbol:'BTCUSDT',positionSide:'BOTH',positionAmt:'0'}]:[{symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:String(state.qty)}];
 await assert.rejects(()=>service.emergencyCloseIfUnprotected());
 assert.equal(posts().length,1);assert.equal(flatClaims().length,0);
});
