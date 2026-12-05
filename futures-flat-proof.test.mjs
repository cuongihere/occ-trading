import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyEmptySymbol} from './futures-flat-proof.mjs';
import {setup} from './test-support/xau-exchange.mjs';

const risk='/fapi/v3/positionRisk',account='/fapi/v2/account';
const zero={symbol:'XAUUSDT',positionSide:'BOTH',positionAmt:'0.000'};
const replaceOwn=(body,row)=>({...body,positions:[...body.positions.filter(p=>p.symbol!=='XAUUSDT'),...row]});

// Use the real signed transport and inspect(). Change only the response from
// the selected endpoint, after setup has finished connecting and arming.
function changeResponse(fx,path,transform){
 const fetchFn=fx.api.fetchFn;
 let reads=0;
 fx.api.fetchFn=async(url,options)=>{
  const response=await fetchFn(url,options);
  if(options.method!=='GET'||new URL(url).pathname!==path)return response;
  const body=await response.json(),changed=transform(body,++reads);
  return {...response,json:async()=>changed};
 };
}

test('Two fresh signed reads confirm XAU flat with omitted or explicit zero V3, independently of other positions',async t=>{
 const fx=await setup(t);
 changeResponse(fx,risk,(_,read)=>read===1?[]:[zero]);
 changeResponse(fx,account,body=>({...body,positions:body.positions.map(row=>
  row.symbol==='BTCUSDT'?{...row,positionAmt:'0.100'}:row)}));
 const start=fx.state.calls.length,snapshot=await verifyEmptySymbol(fx.s);
 assert.equal(snapshot,fx.s.account);
 assert.equal(snapshot.symbol,'XAUUSDT');assert.equal(snapshot.accountPositionBTC,0);
 assert.equal(snapshot.positionSourcesAgree,true);assert.equal(snapshot.hasOtherPositions,true);
 const calls=fx.state.calls.slice(start);
 for(const path of [risk,account,'/fapi/v1/positionSide/dual','/fapi/v1/openOrders','/fapi/v1/openAlgoOrders']){
  const reads=calls.filter(c=>c.path===path);
  assert.equal(reads.length,2,path);assert.ok(reads.every(c=>c.method==='GET'&&c.p.signature),path);
 }
 assert.ok(calls.every(c=>c.method==='GET'));
});

for(const [label,path,change] of [
 ['missing own account row',account,body=>replaceOwn(body,[])],
 ['duplicate own account row',account,body=>replaceOwn(body,[zero,zero])],
 ['account exposure despite empty risk',account,body=>replaceOwn(body,[{...zero,positionAmt:'0.1'}])],
 ['blank account amount',account,body=>replaceOwn(body,[{...zero,positionAmt:' '}])],
 ['nondecimal account amount',account,body=>replaceOwn(body,[{...zero,positionAmt:'0x0'}])],
 ['foreign row instead of empty scoped risk',risk,()=>[{...zero,symbol:'BTCUSDT'}]],
 ['foreign row beside a valid own risk row',risk,()=>[zero,{...zero,symbol:'BTCUSDT'}]],
 ['malformed scoped risk response',risk,()=>[null]],
 ['null risk amount',risk,()=>[{...zero,positionAmt:null}]],
 ['nonzero risk despite zero account',risk,()=>[{...zero,positionAmt:'-0.1'}]],
 ['hedge mode','/fapi/v1/positionSide/dual',()=>({dualSidePosition:true})],
 ['a working ordinary order','/fapi/v1/openOrders',()=>[{symbol:'XAUUSDT',orderId:12,status:'NEW'}]],
 ['a working Algo','/fapi/v1/openAlgoOrders',()=>[{symbol:'XAUUSDT',algoId:34,algoStatus:'NEW'}]]
])test('The second snapshot rejects '+label,async t=>{
 const fx=await setup(t);
 changeResponse(fx,path,(body,read)=>read===2?change(body):body);
 const start=fx.state.calls.length;
 await assert.rejects(verifyEmptySymbol(fx.s));
 assert.equal(fx.state.calls.slice(start).filter(c=>c.path===path).length,2);
 assert.ok(fx.state.calls.slice(start).every(c=>c.method==='GET'));
});

test('A transport change during the second snapshot invalidates otherwise clean evidence',async t=>{
 const fx=await setup(t);
 changeResponse(fx,account,(body,read)=>{
  if(read===2)fx.s.api=null;
  return body;
 });
 await assert.rejects(verifyEmptySymbol(fx.s),/Kết nối hoặc mã đã đổi/);
});
