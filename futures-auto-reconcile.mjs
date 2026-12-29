import {hasContinuation,recoverContinuation} from './futures-continuation.mjs';
import {adoptedProtectionPlan,assertAdoptedBinding,isSameEntryRef,verifyAdoptedExposure,custodyAccount,onlyWatchedEntriesRemoved,unchangedAdoptionTail,hasAdoptionTransfer,resumeAdoptionTransfer} from './futures-adopt-position.mjs';
// The caller serializes each symbol. Exchange reads bind every mutation to a
// durable OCC entry. An absent order in the open list alone proves nothing.
import {existsSync} from 'node:fs';
import {LiveStatsLedger} from './binance-live-stats.mjs';
import {randomBytes} from 'node:crypto';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';
import {definitiveRejection} from './futures-protection-orchestrator.mjs';
import {protectionRequests} from './futures-protection-plan.mjs';
import {recordedProtectionLeg,isSteppedStop} from './futures-managed-stop.mjs';
import {verifyEmptySymbol} from './futures-flat-proof.mjs';
import {isEntryPrefix,verifyAlreadyClosedProtection} from './futures-closed-checkpoint.mjs';
import {readReversalIntent,isReversalIntent} from './futures-reversal-recovery.mjs';
import {advanceStepStop} from './futures-step-stop.mjs';
import {settleProtectiveExit,recoverProtectiveExit} from './futures-protective-close.mjs';

const active=new Set(['NEW','ACCEPTED','PENDING_NEW']);
const inert=new Set(['CANCELED','CANCELLED','REJECTED','EXPIRED']);
const entryPhases=new Set(['ENTRY_SENDING','ENTRY_ACK','LIMIT_FILLED','PROTECTION_REPAIR_START','PROTECTED']);
const roles=['SL','TP1','TP2','TP3'];
const id=x=>(typeof x==='string'||Number.isSafeInteger(x))&&/^[1-9]\d*$/.test(String(x));
const same=(a,b)=>id(a)&&id(b)&&String(a)===String(b);
const yes=x=>x===true||x==='true';
const no=x=>x===false||x==='false';
const positive=x=>(typeof x==='string'||typeof x==='number')&&Number.isFinite(Number(x))&&Number(x)>0;
const ensure=(proof,why)=>{if(!proof)throw Error(why);};
const missing=e=>/Binance GET \/fapi\/v1\/algoOrder HTTP 4\d\d \(code -2013\)/.test(e.message);
const tolerance=s=>Math.min(s.filters.stepSize*1e-5,1e-7);

async function boundEntry(s,cp,intent){
 const local=cp?.entry,base=intent?.clientId;
 if(local?.adoption){assertAdoptedBinding(s,local);ensure(base===local.clientPrefix&&isSameEntryRef(local,intent.orderId),'Hồ sơ nhận vị thế khác giao dịch');return local;}
 ensure(isEntryPrefix(s.symbol,base)&&(!intent.symbol||intent.symbol===s.symbol)&&
  (!local||(local.symbol===s.symbol&&local.clientPrefix===base&&id(local.orderId)&&
   (intent.orderId==null||same(local.orderId,intent.orderId)))),'Intent và hồ sơ lệnh vào OCC chưa khớp');
 const orderId=local?.orderId??intent.orderId;
 ensure(id(orderId)||intent.phase==='ENTRY_SENDING','Không có ID lệnh vào OCC để xác minh');
 const o=await s.api.get('/fapi/v1/order',id(orderId)?{symbol:s.symbol,orderId}:{symbol:s.symbol,origClientOrderId:base});
 const side=o?.side==='BUY'?'LONG':o?.side==='SELL'?'SHORT':null;
 ensure(o?.symbol===s.symbol&&o.positionSide==='BOTH'&&side&&o.clientOrderId===base&&id(o.orderId)&&
  (orderId==null||same(o.orderId,orderId))&&['MARKET','LIMIT'].includes(o.type)&&
  (intent.phase!=='LIMIT_FILLED'||o.type==='LIMIT')&&(!['ENTRY_ACK','ENTRY_SENDING'].includes(intent.phase)||o.type==='MARKET')&&
  !yes(o.closePosition)&&no(o.reduceOnly)&&(!intent.side||intent.side===side)&&(!local||local.side===side)&&
  o.status==='FILLED'&&positive(o.avgPrice)&&positive(o.executedQty)&&Number(o.origQty)===Number(o.executedQty)&&
  (intent.qty==null||intent.phase.startsWith('EMERGENCY_')||Number(intent.qty)===Number(o.executedQty))&&
  (!local||(Number(local.qty)===Number(o.executedQty)&&Number(local.entryPrice)===Number(o.avgPrice))),
  'Binance chưa xác minh được đúng lệnh vào OCC đã khớp đủ');
 const algoPrefix=local?.algoPrefix||intent.algoPrefix||base;
 ensure(isEntryPrefix(s.symbol,algoPrefix)&&(!intent.algoPrefix||algoPrefix===intent.algoPrefix),'Prefix Algo không thuộc giao dịch OCC');
 return {symbol:s.symbol,orderId:String(o.orderId),side,clientPrefix:base,entryPrice:Number(o.avgPrice),qty:Number(o.executedQty),
  ...(algoPrefix!==base?{algoPrefix}:{})};
}

function expectedLegs(s,cp,entry,intent){
 const prefix=entry.algoPrefix||entry.clientPrefix;
 const stored=[cp?.stop,...(cp?.tps||[])].filter(Boolean),known=new Map();
 for(const leg of stored){
  ensure(recordedProtectionLeg(entry,leg)&&id(leg.id)&&positive(leg.triggerPrice)&&
   (leg.role==='SL'||positive(leg.qty))&&!known.has(leg.role)&&!Array.from(known.values()).some(x=>same(x.id,leg.id)),
   'ID hoặc giá SL/TP đã lưu không hợp lệ');
  known.set(leg.role,leg);
 }
 const expected=cp?.repairRoles??(cp?.phase==='PROTECTED'?[...known.keys()]:roles);
 ensure(Array.isArray(expected)&&expected.includes('SL')&&new Set(expected).size===expected.length&&
  expected.every(x=>roles.includes(x))&&[...known.keys()].every(x=>expected.includes(x)),'Danh sách TP gốc không hợp lệ');
 const plan=entry.adoption?adoptedProtectionPlan(s,entry):protectionRequests({symbol:s.symbol,side:entry.side,entryPrice:entry.entryPrice,filledQty:entry.qty,
  stepSize:s.filters.stepSize,tickSize:s.filters.tickSize,clientPrefix:prefix},entry.adoption?.settings||intent.protectionSettings||s.config);
 const pending=cp?.inFlight;
 if(pending)ensure(expected.includes(pending.role)&&typeof pending.clientAlgoId==='string','Yêu cầu Algo đang chờ không hợp lệ');
 return expected.map(role=>{
  const existing=known.get(role);
  const request={...(role==='SL'?plan.stop:plan.tps.find(p=>p.clientAlgoId.endsWith('-'+role)))};
  if(existing){
   request.clientAlgoId=existing.clientId;request.triggerPrice=String(existing.triggerPrice);
   if(role!=='SL')request.quantity=String(existing.qty);
   else if(isSteppedStop(existing)){
    delete request.closePosition;request.reduceOnly='true';request.quantity=String(existing.qty);
   }
  }
  const flight=pending?.role===role?pending:cp?.retiredRequests?.[role]||null;
  if(flight){
   const fake={...(existing||{}),role,clientId:flight.clientAlgoId,id:'1'};
   ensure(recordedProtectionLeg(entry,fake),'Client Algo đang chờ khác mã giao dịch');
   request.clientAlgoId=flight.clientAlgoId;
   if(flight.request)ensure(Object.keys(request).every(k=>String(flight.request[k])===String(request[k]))&&
    Object.keys(flight.request).every(k=>Object.hasOwn(request,k)),'Cấu hình đã khác lệnh SL/TP đang chờ');
  }
  return {role,existing,flight,request};
 });
}

function matchAlgo(s,row,leg,clientId,algoId){
 const p=leg.request;
 ensure(row?.symbol===s.symbol&&row.clientAlgoId===clientId&&id(row.algoId)&&(algoId==null||same(row.algoId,algoId))&&
  row.side===p.side&&row.positionSide==='BOTH'&&row.workingType==='CONTRACT_PRICE'&&
  (row.orderType||row.type)===p.type&&positive(row.triggerPrice)&&Number(row.triggerPrice)===Number(p.triggerPrice)&&
  (yes(p.closePosition)?yes(row.closePosition):(no(row.closePosition)&&yes(row.reduceOnly)&&Number(row.quantity)===Number(p.quantity))),
  'Lệnh '+leg.role+' khác ID, giá, khối lượng hoặc chiều đã lưu');
}

async function readLeg(s,leg,open){
 const {role,flight,existing,request:p}=leg;
 const algoId=flight?flight.algoId:existing?.id;
 let row=open.find(x=>x.clientAlgoId===p.clientAlgoId);
 if(row){
  ensure(existing||flight,'Có Algo mang ID chưa từng được OCC ghi nhận');
  matchAlgo(s,row,leg,p.clientAlgoId,algoId);
  ensure(active.has(row.algoStatus),'Binance đang kích hoạt '+role+'; chờ khớp và đối soát');
  return {...leg,row,state:'open'};
 }
 if(!flight&&!existing)return {...leg,state:'missing'};
 try{row=await s.api.get('/fapi/v1/algoOrder',algoId?{symbol:s.symbol,algoId}:{symbol:s.symbol,clientAlgoId:p.clientAlgoId});}
 catch(error){
  if(flight?.rejected===true&&!algoId&&missing(error))return {...leg,state:'missing',replace:true};
  throw error;
 }
 matchAlgo(s,row,leg,p.clientAlgoId,algoId);
 if(inert.has(row.algoStatus)&&(!row.actualOrderId||String(row.actualOrderId)==='0'))
  return {...leg,row,state:'missing',replace:true};
 ensure(role!=='SL'&&['FINISHED','TRIGGERED'].includes(row.algoStatus)&&id(row.actualOrderId),
  'Chờ Binance xác nhận kết quả '+role+'; không gửi thêm lệnh');
 const child=await s.api.get('/fapi/v1/order',{symbol:s.symbol,orderId:row.actualOrderId});
 ensure(child?.symbol===s.symbol&&same(child.orderId,row.actualOrderId)&&child.positionSide==='BOTH'&&child.side===p.side&&
  child.type==='MARKET'&&yes(child.reduceOnly)&&!yes(child.closePosition)&&child.status==='FILLED'&&
  Number(child.executedQty)===Number(p.quantity)&&Number(child.origQty)===Number(p.quantity)&&positive(child.avgPrice),
  'Chưa chứng minh được '+role+' khớp đủ bằng lệnh thực thi trên Binance');
 return {...leg,row,state:'filled',childId:String(child.orderId)};
}

async function view(s,cp,entry,intent){
 const before=await custodyAccount(s,entry,await s.inspect());
 ensure(before?.symbol===s.symbol&&before.canTrade&&before.positionSourcesAgree===true&&before.dualSidePosition===false&&
  (entry.adoption||before.marginType==='ISOLATED')&&before.openOrders===0&&
  Math.sign(before.positionBTC)===(entry.side==='LONG'?1:-1)&&before.positionBTC===before.accountPositionBTC&&
  Math.abs(before.entryPrice-entry.entryPrice)<s.filters.tickSize*0.50001&&Math.abs(before.positionBTC)<=entry.qty+tolerance(s),
  'Khối lượng, chiều, giá vốn hoặc lệnh chờ không khớp vị thế OCC');
 const rawOpen=await s.api.get('/fapi/v1/openAlgoOrders',{symbol:s.symbol});
 const open=onlyWatchedEntriesRemoved(s,entry,rawOpen);
 ensure(Array.isArray(open)&&open.length===before.openAlgos,'Binance chưa đồng bộ danh sách SL/TP');
 const legs=[];
 for(const leg of expectedLegs(s,cp,entry,intent))legs.push(await readLeg(s,leg,open));
 const activeRows=legs.filter(l=>l.state==='open').map(l=>l.row);
 ensure(activeRows.length===open.length&&open.every(r=>activeRows.includes(r))&&new Set(open.map(r=>String(r.algoId))).size===open.length,
  'Có SL/TP ngoài giao dịch OCC; giữ nguyên để đối soát');
 return {cp,account:before,legs,qty:Math.abs(before.positionBTC),manualFills:cp?.stepStop?.manualFills||{},partialCloses:intent.protectivePartialFills??[]};
}

// A manually reopened position may coincidentally have the same quantity and
// entry price. Require the complete fill chain before creating any new exits.
async function proveFills(s,entry,v){
 if(entry.adoption)return (await verifyAdoptedExposure(s,v.cp,v.account)).last;
 const symbol=s.symbol;
 const first=await s.api.get('/fapi/v1/userTrades',{symbol,orderId:entry.orderId,limit:1000});
 ensure(Array.isArray(first)&&first.length>0&&first.length<1000&&first.every(t=>same(t.orderId,entry.orderId)&&
  id(t.id)&&positive(t.qty)&&t.symbol===symbol&&t.positionSide==='BOTH'&&t.side===(entry.side==='LONG'?'BUY':'SELL'))&&
  Math.abs(first.reduce((n,t)=>n+Number(t.qty),0)-entry.qty)<=tolerance(s),'Thiếu lịch sử khớp của lệnh vào OCC');
 const fromId=first.reduce((a,b)=>BigInt(b.id)<BigInt(a.id)?b:a).id;
 const trades=await s.api.get('/fapi/v1/userTrades',{symbol,fromId:String(fromId),limit:1000});
 ensure(Array.isArray(trades)&&trades.length>0&&trades.length<1000,'Lịch sử khớp sau entry chưa đầy đủ');
 const allowed=new Map([[entry.orderId,entry.qty]]),seen=new Set(),sum=new Map();
 for(const leg of v.legs.filter(x=>x.state==='filled')){
  ensure(!allowed.has(leg.childId),'ID khớp TP bị trùng');
  allowed.set(leg.childId,Number(leg.request.quantity));
 }
 // A reduce-only MARKET may finish with a partial execution. Its surviving
 // quantity can only be closed once this signed order is itself terminal.
 ensure(Array.isArray(v.partialCloses),'Biên nhận lệnh đóng khớp một phần không hợp lệ');
 const closeIds=new Set();
 for(const r of v.partialCloses){
  const reasonMatches=r?.role==='SL'?['STOP_MISSING','PARTIAL_STOP'].includes(r.reason):
   r?.role==='TP3'&&['MISSING','FILLED','PARTIAL_TP3'].includes(r.reason);
  ensure(reasonMatches&&id(r.orderId)&&!allowed.has(String(r.orderId))&&isEntryPrefix(symbol,r.clientId)&&
   r.clientId!==entry.clientPrefix&&!closeIds.has(r.clientId)&&positive(r.triggerPrice)&&
   positive(r.quantity)&&Number(r.quantity)<=entry.qty&&positive(r.executedQty)&&Number(r.executedQty)<Number(r.quantity),
   'Biên nhận lệnh đóng một phần không khớp giao dịch OCC');
  const o=await s.api.get('/fapi/v1/order',{symbol,orderId:String(r.orderId)});
  ensure(o?.symbol===symbol&&same(o.orderId,r.orderId)&&o.clientOrderId===r.clientId&&o.positionSide==='BOTH'&&
   o.side===(entry.side==='LONG'?'SELL':'BUY')&&o.type==='MARKET'&&yes(o.reduceOnly)&&!yes(o.closePosition)&&
   ['EXPIRED','EXPIRED_IN_MATCH','CANCELED','CANCELLED'].includes(o.status)&&positive(o.avgPrice)&&
   Number(o.origQty)===Number(r.quantity)&&Number(o.executedQty)===Number(r.executedQty),
   'Binance chưa xác nhận lệnh đóng một phần đã kết thúc');
  allowed.set(String(r.orderId),Number(r.executedQty));closeIds.add(r.clientId);
 }
 // A manual TP requested through OCC also has a durable order ID. Older
 // versions only recorded it in the P&L ledger. Consult that ledger solely
 // for an otherwise unexplained execution, then verify it directly on Binance.
 const extraOrders=new Set(trades.filter(t=>!allowed.has(String(t.orderId))).map(t=>String(t.orderId)));
 if(extraOrders.size){
  let ledgerOrders;
  const usedRoles=new Set(v.legs.map(l=>l.role));
  for(const key of extraOrders){
   const proof=Object.entries(v.manualFills).find(([,item])=>same(item.orderId,key));
   let role=proof?.[0],clientId=proof?.[1]?.clientId;
   if(!proof&&existsSync(s.ledgerPath)){
    if(!ledgerOrders){
     const ledger=new LiveStatsLedger(s.ledgerPath,{symbol});
     try{ledgerOrders=ledger.orders();}finally{ledger.close();}
    }
    const row=ledgerOrders.find(o=>same(o.order_id,key)&&o.group_id===entry.clientPrefix);
    role=row?.role;clientId=row?.client_id;
   }
   ensure(['TP1','TP2','TP3'].includes(role)&&!usedRoles.has(role)&&isEntryPrefix(symbol,clientId)&&clientId!==entry.clientPrefix,
    'Có giao dịch ngoài OCC sau lệnh vào');
   const o=await s.api.get('/fapi/v1/order',{symbol,orderId:key});
   ensure(o?.symbol===symbol&&same(o.orderId,key)&&o.clientOrderId===clientId&&o.positionSide==='BOTH'&&
    o.side===(entry.side==='LONG'?'SELL':'BUY')&&o.type==='MARKET'&&yes(o.reduceOnly)&&!yes(o.closePosition)&&
    o.status==='FILLED'&&positive(o.executedQty)&&Number(o.executedQty)===Number(o.origQty)&&positive(o.avgPrice)&&
    (!proof||Number(proof[1].leg.qty)===Number(o.executedQty)),'Không xác minh được lệnh chốt tay của OCC');
   usedRoles.add(role);allowed.set(key,Number(o.executedQty));
  }
 }
 const entryIds=new Set(first.map(t=>String(t.id)));
 for(const t of trades){
  const k=String(t.orderId),n=String(t.id),opening=k===entry.orderId;
  ensure(id(t.id)&&!seen.has(n)&&t.symbol===symbol&&t.positionSide==='BOTH'&&positive(t.qty)&&allowed.has(k)&&
   t.side===((entry.side==='LONG')===opening?'BUY':'SELL')&&(!opening||entryIds.has(n)),
   'Có giao dịch khác sau lệnh vào OCC hoặc thiếu bằng chứng khớp');
  seen.add(n);sum.set(k,(sum.get(k)||0)+Number(t.qty));
 }
 ensure([...entryIds].every(n=>seen.has(n))&&[...allowed].every(([k,n])=>Math.abs((sum.get(k)||0)-n)<=tolerance(s))&&
  Math.abs(entry.qty-[...allowed.entries()].slice(1).reduce((n,[,q])=>n+q,0)-v.qty)<=tolerance(s),
  'Khối lượng Binance không bằng lệnh vào trừ các TP đã khớp');
 return trades.reduce((last,t)=>BigInt(t.id)>BigInt(last.id)?t:last);
}

function savedLeg(leg){
 const {role,row,request:p,existing}=leg;
 return {...existing,role,id:String(row.algoId),clientId:row.clientAlgoId,type:p.type,triggerPrice:Number(p.triggerPrice),
  qty:p.quantity?Number(p.quantity):null};
}
function copyLeg(cp,leg){
 if(leg.role==='SL')cp.stop=leg;
 else cp.tps=[...cp.tps.filter(x=>x.role!==leg.role),leg].sort((a,b)=>a.role.localeCompare(b.role));
}

async function recoverOpen(s,disk,initial,intent){
 let cp=initial?.entry?{...initial,tps:[...(initial.tps||[])]}:{};
 const entry=await boundEntry(s,initial,intent);
 cp={...cp,phase:cp.phase||'ENTRY_VERIFIED',entry,stop:cp.stop||null,tps:cp.tps||[]};
 for(let attempt=0;attempt<16;attempt++){
  const v=await view(s,cp,entry,intent);
  const lastFill=await proveFills(s,entry,v);
  const final=v.legs.find(l=>l.role==='TP3');
  if(!initial?.entry && attempt===0)disk.save(cp);
  const terminal=final&&v.legs.filter(x=>x.role==='TP1'||x.role==='TP2').every(x=>
   entry.side==='LONG'?Number(x.request.triggerPrice)<=Number(final.request.triggerPrice):
    Number(x.request.triggerPrice)>=Number(final.request.triggerPrice));
  const finalReason=terminal?(final.state==='filled'?'FILLED':final.state==='missing'?'MISSING':null):null;
  const stop=v.legs.find(l=>l.role==='SL'&&l.state==='missing');
  const partial=v.partialCloses.at(-1);
  if(partial){
   const reason=partial.role==='SL'?'PARTIAL_STOP':'PARTIAL_TP3',triggerPrice=Number(partial.triggerPrice);
   const verify=async()=>{
    const fresh=await view(s,cp,entry,intent);await proveFills(s,entry,fresh);
    ensure(Math.abs(fresh.qty-v.qty)<=tolerance(s),'Vị thế đã đổi khi xác minh phần lệnh đóng còn lại');
    return {entryOrderId:entry.orderId,remainingQty:fresh.qty,reason,triggerPrice};
   };
   if(await settleProtectiveExit(s,{entry,triggerPrice,remainingQty:v.qty,reason,verify}))
    return cleanFlat(s,disk,cp,readReversalIntent(s));
   throw Error('Đang xác minh phần còn lại của lệnh đóng bảo vệ');
  }
  for(const [targetLeg,reason] of [[final,finalReason],[stop,stop?'STOP_MISSING':null]]){
   if(!reason)continue;
   const triggerPrice=Number(targetLeg.request.triggerPrice);
   const verify=async()=>{
    const fresh=await view(s,cp,entry,intent);await proveFills(s,entry,fresh);
    const target=fresh.legs.find(l=>l.role===targetLeg.role);
    ensure(target?.state===targetLeg.state&&Math.abs(fresh.qty-v.qty)<=tolerance(s),'TP3 hoặc vị thế đã thay đổi');
    return {entryOrderId:entry.orderId,remainingQty:fresh.qty,reason,triggerPrice};
   };
   try{
    if(await settleProtectiveExit(s,{entry,triggerPrice,remainingQty:v.qty,reason,verify}))
     return cleanFlat(s,disk,cp,readReversalIntent(s));
   }catch(error){
    const stopMissing=v.legs.some(l=>l.role==='SL'&&l.state==='missing');
    if(!stopMissing||reason==='FILLED'||error.code!=='OCC_QUOTE_UNAVAILABLE'||readReversalIntent(s)?.phase==='PROTECTIVE_MARKET_SENDING')throw error;
    // Public price may be unavailable. A missing STOP still gets priority.
    s.log('PROTECTION_RECHECK',s.symbol+' · '+error.message);
   }
  }
  if(cp.inFlight){
   const f=v.legs.find(l=>l.role===cp.inFlight.role);
   if(f.state!=='missing'){
    copyLeg(cp,savedLeg(f));if(cp.retiredRequests)delete cp.retiredRequests[f.role];
   }else{
    ensure(f.replace,'Kết quả lệnh Algo đang gửi chưa rõ');
    cp.retiredRequests={...cp.retiredRequests,[f.role]:cp.inFlight};
   }
   cp.inFlight=null;disk.save(cp);continue;
  }
  const needed=v.legs.filter(l=>l.state==='missing');
  let missingLeg=needed.find(l=>l.role==='SL');
  if(!missingLeg&&needed.length){
   const quote=await s.api.get('/fapi/v1/ticker/price',{symbol:s.symbol});
   ensure(quote?.symbol===s.symbol&&positive(quote.price),'Chưa đọc được giá hợp đồng Binance');
   missingLeg=needed.find(l=>entry.side==='LONG'?Number(quote.price)<Number(l.request.triggerPrice):Number(quote.price)>Number(l.request.triggerPrice));
   ensure(missingLeg,'Giá hiện tại đã vượt mức TP còn thiếu; tiếp tục theo dõi SL và đối soát TP3');
  }
  if(!missingLeg){
   for(const leg of v.legs)copyLeg(cp,savedLeg(leg));
   cp.phase='PROTECTED';cp.halted=false;cp.inFlight=null;
   delete cp.repairRoles;delete cp.retiredRequests;
   disk.save(cp);
   s.saveIntent({phase:'PROTECTED',clientId:entry.clientPrefix,orderId:entry.orderId});
   s.activeProtection=cp;s.previousProtection=null;
   await s.verifyManagedPositionForResume({monitorOnly:true});
   s.observeExistingOnly=!s.armed;s.stepMonitorRecovery=null;s.halted=false;s.error=null;
   s.recoveryStatus='monitoring';
   try{if(!entry.adoption)s.registerRealOrder({orderId:entry.orderId,groupId:entry.clientPrefix,clientId:entry.clientPrefix,
    role:'ENTRY',side:entry.side==='LONG'?'BUY':'SELL'});}catch(e){s.log('HISTORY_FAILED',e.message);}
   return {status:'protected',orderId:entry.orderId};
  }
  const {role,request,replace}=missingLeg;
  const p={...request};
  if(replace)p.clientAlgoId=(entry.algoPrefix||entry.clientPrefix)+'-R'+randomBytes(3).toString('hex')+'-'+role;
  // A slow ticker read may span a manual close/reopen at the same price,
  // or replacement of a different Algo. Recheck identities, not only totals.
  const current=await custodyAccount(s,entry,await s.inspect()),live=v.legs.filter(l=>l.state==='open');
  const [rawOpen,tail]=await Promise.all([
   s.api.get('/fapi/v1/openAlgoOrders',{symbol:s.symbol}),
   entry.adoption?unchangedAdoptionTail(s,lastFill):s.api.get('/fapi/v1/userTrades',{symbol:s.symbol,fromId:String(lastFill.id),limit:2})
  ]);
  const open=onlyWatchedEntriesRemoved(s,entry,rawOpen);
  ensure(current.positionSourcesAgree&&current.canTrade&&current.dualSidePosition===false&&(entry.adoption||current.marginType==='ISOLATED')&&
   current.openOrders===0&&current.openAlgos===live.length&&Array.isArray(open)&&open.length===live.length&&
   current.positionBTC===(entry.side==='LONG'?v.qty:-v.qty)&&current.accountPositionBTC===current.positionBTC&&
   Math.abs(current.entryPrice-entry.entryPrice)<s.filters.tickSize*0.50001&&(entry.adoption?tail===true:Array.isArray(tail)&&tail.length===1&&
   same(tail[0].id,lastFill.id)&&same(tail[0].orderId,lastFill.orderId)&&tail[0].symbol===s.symbol),
   'Vị thế hoặc lịch sử khớp đã thay đổi trước khi đặt lại '+role);
  for(const l of live){
   const row=open.find(r=>same(r.algoId,l.row.algoId));
   matchAlgo(s,row,l,l.row.clientAlgoId,l.row.algoId);
   ensure(active.has(row.algoStatus),'SL/TP đã thay đổi trước khi đặt lại '+role);
  }
  cp.repairRoles=v.legs.map(x=>x.role);cp.halted=true;cp.phase=role==='SL'?'SL_SENDING':'TP_SENDING';
  cp.inFlight={role,clientAlgoId:p.clientAlgoId,request:p,at:Date.now()};disk.save(cp);
  let ack;
  try{ack=await s.api.post('/fapi/v1/algoOrder',p);}
  catch(error){
   if(definitiveRejection(error)){cp.inFlight.rejected=true;disk.save(cp);}
   throw error;
  }
  ensure(id(ack?.algoId)&&ack.clientAlgoId===p.clientAlgoId,'Binance chưa xác nhận ID '+role);
  cp.inFlight.algoId=String(ack.algoId);disk.save(cp);
  s.log('AUTO_PROTECTION_SUBMITTED',s.symbol+' · Đã gửi riêng '+role+'; đang xác minh trên Binance',{orderId:String(ack.algoId),clientId:p.clientAlgoId});
 }
 throw Error('SL/TP tiếp tục thay đổi; sẽ đối soát lại');
}

async function cleanFlat(s,disk,cp,intent){
 if(cp?.phase==='PROTECTED'&&!cp.inFlight&&!cp.halted&&['PROTECTED','STALE_ALGO_CANCEL_SENDING'].includes(intent?.phase)){
  await s.reconcileVerifiedClosedPosition({internalLock:true,auto:true});
  return {status:'clean'};
 }
 if(!cp?.entry&&(!intent||intent.phase==='CLEARED')){
  await verifyEmptySymbol(s);
  ensure(!cp?.inFlight&&!cp?.stop&&!cp?.tps?.length,'Còn hồ sơ Algo chưa xác minh');
  if(s.halted||s.previousProtection||s.activeProtection)s.clearClosedProtection(0);
  return {status:'clean'};
 }
 if(!cp?.entry&&!cp?.inFlight&&!cp?.stop&&!cp?.tps?.length&&['ENTRY_SENDING','ENTRY_ACK'].includes(intent?.phase)){
  ensure(isEntryPrefix(s.symbol,intent.clientId)&&(!intent.symbol||intent.symbol===s.symbol)&&
   (!intent.orderId||id(intent.orderId))&&['LONG','SHORT'].includes(intent.side),'Thiếu danh tính lệnh vào chưa khớp');
  let check,verifiedMissing=false;
  try{check=await s.api.get('/fapi/v1/order',intent.orderId?{symbol:s.symbol,orderId:intent.orderId}:
   {symbol:s.symbol,origClientOrderId:intent.clientId});}
  catch(error){
   if(intent.phase!=='ENTRY_SENDING'||intent.orderId||intent.rejected!==true||
      !Number.isSafeInteger(intent.rejectedAt)||s.api.exchangeNow()-intent.rejectedAt<=15000||
      !/Binance GET \/fapi\/v1\/order HTTP 4\d\d \(code -2013\)/.test(error.message))throw error;
   verifiedMissing=true;
  }
  ensure(verifiedMissing||check&&typeof check==='object','Binance trả danh tính lệnh vào không hợp lệ');
  if(verifiedMissing||(inert.has(check.status)||check.status==='EXPIRED_IN_MATCH')&&String(check.executedQty).trim()!==''&&Number(check.executedQty)===0){
   if(check)ensure(check.symbol===s.symbol&&check.positionSide==='BOTH'&&check.type==='MARKET'&&
    check.side===(intent.side==='LONG'?'BUY':'SELL')&&no(check.reduceOnly)&&!yes(check.closePosition)&&
    check.clientOrderId===intent.clientId&&id(check.orderId)&&(!intent.orderId||same(check.orderId,intent.orderId))&&
    (intent.qty==null||positive(check.origQty)&&Number(check.origQty)===Number(intent.qty))&&
    (typeof check.executedQty==='number'||typeof check.executedQty==='string'),'Không xác minh được lệnh vào không khớp');
   await verifyEmptySymbol(s);s.clearClosedProtection(0);return {status:'clean'};
  }
 }
 if(cp?.phase==='PROTECTED'&&!cp.inFlight&&!cp.halted&&!entryPhases.has(intent?.phase)){
  // Bind the submitted manual/emergency exit to its actual FILLED Binance
  // order before using the entry to identify any remaining orphan Algos.
  await verifyAlreadyClosedProtection(s,cp,intent,{allowOwnedOrphans:true});
  intent={phase:'PROTECTED',orderId:cp.entry.orderId,clientId:cp.entry.clientPrefix};
 }
 ensure(intent&&(entryPhases.has(intent.phase)||['EMERGENCY_CLOSE_SENDING','EMERGENCY_CLOSED'].includes(intent.phase)),
  'Checkpoint đang có thao tác chưa xác minh; giữ lại để kiểm tra');
 const entry=await boundEntry(s,cp,intent);
 if(intent.closeId){
  const close=await s.api.get('/fapi/v1/order',{symbol:s.symbol,origClientOrderId:intent.closeId});
  ensure(isEntryPrefix(s.symbol,intent.closeId)&&intent.closeId!==entry.clientPrefix&&close?.clientOrderId===intent.closeId&&id(close.orderId)&&
   (!intent.closeOrderId||same(close.orderId,intent.closeOrderId))&&close.symbol===s.symbol&&close.positionSide==='BOTH'&&
   yes(close.reduceOnly)&&close.type==='MARKET'&&close.side===(entry.side==='LONG'?'SELL':'BUY')&&
   close.status==='FILLED'&&positive(close.executedQty)&&Number(close.executedQty)===Number(intent.qty),
   'Lệnh đóng khẩn cấp chưa có xác nhận khớp');
 }
 const record=cp?.entry?{...cp}:{phase:'HALTED',entry,stop:null,tps:[],inFlight:null,halted:true};
 const legs=expectedLegs(s,record,entry,intent);
 const owned=legs.filter(l=>l.existing||l.flight);
 let cancelled=0;
 for(const leg of owned){
  const expectedId=leg.flight?leg.flight.algoId:leg.existing?.id;
  const clientId=leg.request.clientAlgoId;
  let row;
  try{row=await s.api.get('/fapi/v1/algoOrder',expectedId?{symbol:s.symbol,algoId:expectedId}:{symbol:s.symbol,clientAlgoId:clientId});}
  catch(error){
   if(leg.flight?.rejected===true&&!expectedId&&missing(error))continue;
   throw error;
  }
  matchAlgo(s,row,leg,clientId,expectedId);
  if(inert.has(row.algoStatus)||row.algoStatus==='FINISHED')continue;
  ensure(active.has(row.algoStatus),'Đang chờ kết quả Algo '+leg.role);
  for(let i=0;i<2;i++){
   const a=await s.inspect(),open=await s.api.get('/fapi/v1/openAlgoOrders',{symbol:s.symbol});
   ensure(a.positionSourcesAgree&&a.positionBTC===0&&a.accountPositionBTC===0&&a.dualSidePosition===false&&
    a.openOrders===0&&Array.isArray(open)&&a.openAlgos===open.length&&open.some(r=>same(r.algoId,row.algoId)),
    'Vị thế chưa FLAT hoặc danh sách Algo đang thay đổi');
   for(const r of open){
    const known=owned.find(l=>l.request.clientAlgoId===r.clientAlgoId);
    ensure(known,'Có lệnh ngoài giao dịch OCC; giữ lại để kiểm tra');
    matchAlgo(s,r,known,known.request.clientAlgoId,known.flight?known.flight.algoId:known.existing?.id);
    ensure(active.has(r.algoStatus),'Đang chờ Algo kết thúc');
   }
  }
  if(record.cleanup?.id===String(row.algoId)){
   // DELETE is scoped to this exact orphan. An unknown reply gets a later,
   // independently verified pass after the signed request has expired.
   ensure(Number.isSafeInteger(record.cleanup.at)&&s.api.exchangeNow()-record.cleanup.at>15000,
    'Đợi Binance xác nhận yêu cầu hủy Algo cũ');
  }
  record.cleanup={id:String(row.algoId),at:s.api.exchangeNow()};disk.save(record);
  await s.api.del('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:row.algoId});cancelled++;
 }
 await verifyEmptySymbol(s);
 s.clearClosedProtection(cancelled);
 return {status:'clean'};
}

export function installAutoReconcile(BrowserFutures){
 BrowserFutures.prototype.autoReconcile=async function(){
  if(!this.api||!this.account||this.environment!=='production'||this.connecting||this.busy)
   return {status:'skipped'};
  this.busy=true;this.lastRecoveryCheck=Date.now();
  let idle=false;
  try{
   if(hasContinuation(this))return await recoverContinuation(this);
   if(hasAdoptionTransfer(this))return await resumeAdoptionTransfer(this);
   let intent=readReversalIntent(this);
   if(this.hasPendingStepStop()){
    ensure(!isReversalIntent(intent)&&!this.pendingLimit,'Có nhiều thao tác chưa xác minh');
    await advanceStepStop(this,{recoverOnly:true,retryConfirmedCancel:'auto'});
    this.assertNoPendingStepStop();
    intent=readReversalIntent(this);
   }
   if(this.pendingLimit){
    await this.monitorPendingLimit({allowClosedPosition:true,retryConfirmedCancel:true});
    if(this.pendingLimit)return {status:'pending'};
    intent=readReversalIntent(this);
   }
   if(isReversalIntent(intent)){
    await this.reconcileInterruptedReversal({internalLock:true,auto:true});
    return {status:'clean'};
   }
   if(intent?.phase==='PROTECTIVE_MARKET_SENDING'){
    await recoverProtectiveExit(this);
    intent=readReversalIntent(this);
   }
   const disk=new ProtectionCheckpoint(this.protectionPath),cp=disk.load();
   idle=!this.halted&&!this.activeProtection&&!this.previousProtection&&(!cp||cp.phase==='IDLE')&&(!intent||intent.phase==='CLEARED');
   const a=await this.inspect();
   ensure(a.positionSourcesAgree===true&&a.dualSidePosition===false,'Binance chưa xác minh đồng nhất vị thế One-way');
   if(idle){
    return {status:a.positionBTC===0&&!a.openAlgos&&!a.openOrders?'clean':'skipped'};
   }
   if(a.positionBTC===0)return await cleanFlat(this,disk,cp,intent);
   ensure(intent&&entryPhases.has(intent.phase),'Không có hồ sơ lệnh vào OCC cho vị thế đang mở');
   if(!this.halted&&this.activeProtection&&!intent.protectivePartialFills?.length&&this.canResumeManagedPosition()){
    try{
     await this.verifyManagedPositionForResume({monitorOnly:true,account:a});
     const final=this.activeProtection.tps.find(leg=>leg.role==='TP3');
     if(!final||Math.abs(a.positionBTC)===Number(this.activeProtection.entry.qty))return {status:'protected',orderId:this.activeProtection.entry.orderId};
     const open=await this.api.get('/fapi/v1/openAlgoOrders',{symbol:this.symbol});
     if(Array.isArray(open)&&open.some(o=>same(o.algoId,final.id)&&o.clientAlgoId===final.clientId&&active.has(o.algoStatus)))
      return {status:'protected',orderId:this.activeProtection.entry.orderId};
    }catch{/* Resolve missing or partially constructed legs against individual signed IDs. */}
   }
   return await recoverOpen(this,disk,cp,intent);
  }catch(error){
   // Hold only this session's order gate; never rearm it or interfere with account credentials.
   if(!idle){this.halted=true;this.recoveryStatus='auto_pending';this.error=this.symbol+' · '+error.message;}
   throw error;
  }finally{this.busy=false;}
 };
}
