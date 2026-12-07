// Extends the signed XAU HTTP fixture with Binance's conditional order history:
// activation produces a distinct child order, which can fill over multiple trades.
import assert from 'node:assert/strict';
import {setup} from './xau-exchange.mjs';

export async function steppedTrade(t,{side='LONG',enabled=true,symbol='XAUUSDT'}={}){
 const fixture=await setup(t,{fillImmediately:true,allowMarketEntry:true,symbol});
 const {s,api,state}=fixture,archive=new Map(),fetchFn=api.fetchFn;
 let rejectStep=null;
 const reply=(body,ok=true)=>({ok,status:ok?200:400,json:async()=>structuredClone(body)});
 api.fetchFn=async(url,options)=>{
  const u=new URL(url),path=u.pathname,method=options.method;
  const p=Object.fromEntries(new URLSearchParams(method==='POST'?options.body:u.search));
  if(path==='/fapi/v1/algoOrder'&&method==='GET'){
   const records=[...state.algos,...archive.values()];
   const algo=records.find(a=>p.algoId?String(a.algoId)===p.algoId:a.clientAlgoId===p.clientAlgoId);
   const body=algo?{...algo}:{code:-2013,msg:'Order does not exist.'};
   state.calls.push({path,method,p,response:body});
   return reply(body,!!algo);
  }
  if(path==='/fapi/v1/algoOrder'&&method==='DELETE'){
   const algo=state.algos.find(o=>String(o.algoId)===p.algoId);
   const response=await fetchFn(url,options);
   if(algo&&response.ok)archive.set(String(algo.algoId),{...algo,algoStatus:'CANCELED'});
   return response;
  }
  if(rejectStep&&path==='/fapi/v1/algoOrder'&&method==='POST'&&/-SL[12]$/.test(p.clientAlgoId)){
   const body={code:rejectStep,msg:'Mock conditional STOP rejected'};state.calls.push({path,method,p,response:body});
   return reply(body,false);
  }
  return fetchFn(url,options);
 };
 s.disarm();s.saveConfig({...s.config,stepStopEnabled:enabled});
 await s.arm('CHAP NHAN BTC FUTURES',state.marketPrice);
 let bar=0;
 async function signal(direction){
  const price=state.marketPrice;
  await s.signal({id:'step-e2e-'+(++bar),symbol:s.symbol,side:direction,barTime:bar*900000,
   candleClose:price,crossPrice:price,triggerPrice:price},true,
   ()=>({symbol:s.symbol,live:true,lastPrice:price,lastReceivedAt:Date.now()}));
  if(s.pendingLimit)await s.pollLimit();
 }
 await signal(side);assert.ok(s.activeProtection,s.error);
 const findLeg=role=>state.algos.find(a=>a.clientAlgoId.endsWith('-'+role));
 function fillLeg(role,{quantity=null}={}){
  const algo=findLeg(role)||[...archive.values()].find(a=>a.clientAlgoId.endsWith('-'+role));
  assert.ok(algo,'Missing simulated Binance algo '+role);
  const id=String(algo.algoId);
  const child=state.orders.get(String(algo.actualOrderId))||{
   orderId:++state.nextId,clientOrderId:'exchange-child-'+id,symbol:s.symbol,positionSide:'BOTH',
   side:algo.side,type:'MARKET',reduceOnly:true,executedQty:'0',
   origQty:algo.closePosition?String(Math.abs(state.qty)):algo.quantity
  };
  const before=Number(child.executedQty),goal=Number(child.origQty);
  const fill=quantity??Math.min(goal-before,Math.abs(state.qty));
  assert.ok(fill>0&&fill<=Math.abs(state.qty)+1e-9&&before+fill<=goal+1e-9);
  const total=Number((before+fill).toFixed(8));
  state.marketPrice=Number(algo.triggerPrice);
  child.executedQty=String(total);child.avgPrice=String(state.marketPrice);
  child.status=total+1e-9>=goal?'FILLED':'PARTIALLY_FILLED';
  state.orders.set(String(child.orderId),child);
  state.qty=Number((state.qty+(algo.side==='SELL'?-fill:fill)).toFixed(8));
  state.algos=state.algos.filter(o=>String(o.algoId)!==id);
  archive.set(id,{...algo,algoStatus:'FINISHED',actualOrderId:String(child.orderId),actualPrice:child.avgPrice});
  return child;
 }
 return {...fixture,findLeg,fillLeg,signal,archive,rejectStep:code=>{rejectStep=code;}};
}
