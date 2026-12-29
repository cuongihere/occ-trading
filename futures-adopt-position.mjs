// Explicit per-symbol custody starts with the signed net position and trade cursor.
// A position can have many opening orders. Its local reference never denotes a Binance order.
import {continuationAlias} from './futures-continuation.mjs';
import {currentWatchedEntries} from './futures-adopt-pending.mjs';
import {createHash,randomBytes} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';
import {protectionRequests} from './futures-protection-plan.mjs';
import {liveTargets,bufferedEntryStop} from './futures-sizing.mjs';
import {syncAdoptedExits,cleanupAdoptedExits} from './futures-adopt-exits.mjs';

const id=x=>(typeof x==='string'||Number.isSafeInteger(x))&&/^[0-9]+$/.test(String(x));
const positive=x=>typeof x!=='boolean'&&Number.isFinite(Number(x))&&Number(x)>0;
const requireProof=(ok,message)=>{if(!ok)throw Error('Nhận quản lý vị thế: '+message);};
const journal=s=>s.intentPath+'.adoption';
const read=p=>existsSync(p)?JSON.parse(readFileSync(p,'utf8')):null;
function write(p,r){writeFileSync(p+'.pending',JSON.stringify(r),{mode:0o600,flush:true});renameSync(p+'.pending',p);}
function fingerprint(s){
 requireProof(typeof s.api?.key==='string'&&s.api.key.length>0,'thiếu danh tính kết nối Binance');
 return createHash('sha256').update(s.api.key).digest('hex');
}
const sign=e=>e.side==='LONG'?1:-1;
const near=(s,x,y)=>Math.abs(x-y)<=s.filters.stepSize*1e-6;
export const hasAdoptionTransfer=s=>existsSync(journal(s));
export const isPositionReference=e=>e?.adoption?.version===1&&e.orderId==='ADOPT-'+e.clientPrefix;
export const isSameEntryRef=(e,value)=>String(value)===String(e?.orderId)&&(isPositionReference(e)||id(value));
export function assertAdoptedBinding(s,e){
 requireProof(isPositionReference(e)&&e.symbol===s.symbol&&e.adoption.key===fingerprint(s)&&
  ['LONG','SHORT'].includes(e.side)&&positive(e.entryPrice)&&positive(e.qty)&&
  Number.isSafeInteger(e.adoption.at)&&e.adoption.at>0,'hồ sơ khác mã, tài khoản hoặc vị thế');
}
const tailRow=r=>r?{id:String(r.id),orderId:String(r.orderId)}:null;
async function latest(s){
 const rows=await s.api.get('/fapi/v1/userTrades',{symbol:s.symbol,limit:1});
 requireProof(Array.isArray(rows)&&rows.length<=1&&rows.every(r=>r.symbol===s.symbol&&id(r.id)&&id(r.orderId)),'chưa xác minh được lượt khớp mới nhất');
 return tailRow(rows[0]);
}
const sameTail=(a,b)=>a?.id===b?.id&&a?.orderId===b?.orderId;
export async function unchangedAdoptionTail(s,last){return sameTail(last,await latest(s));}
async function readSince(s,e){
 const start=e.adoption.cursor,params=start?{fromId:String(start.id)}:{};
 const all=await s.api.get('/fapi/v1/userTrades',{symbol:s.symbol,...params,limit:1000});
 requireProof(Array.isArray(all)&&(!start||all.some(r=>sameTail(tailRow(r),start)))&&all.length<1000&&
  all.every(r=>id(r.id)&&id(r.orderId)&&r.symbol===s.symbol&&r.positionSide==='BOTH'&&['BUY','SELL'].includes(r.side)&&positive(r.qty))&&
  new Set(all.map(r=>String(r.id))).size===all.length,'lịch sử khớp sau khi nhận quản lý chưa đầy đủ');
 return all.filter(r=>start?BigInt(r.id)>BigInt(start.id):Number(r.time)>=e.adoption.at);
}
function watched(r,w){return r?.symbol&&r.positionSide==='BOTH'&&[false,'false'].includes(r.reduceOnly)&&
 (r.closePosition==null||[false,'false'].includes(r.closePosition))&&w.side===r.side&&(
 w.orderId!=null&&r.orderId!=null&&String(r.orderId)===String(w.orderId)&&r.clientOrderId===w.clientId||
 w.algoId!=null&&r.algoId!=null&&String(r.algoId)===String(w.algoId)&&r.clientAlgoId===w.clientAlgoId);}
export function onlyWatchedEntriesRemoved(s,e,rows){
 const watch=[...(e?.adoption?.watch||[]),...currentWatchedEntries(s)];
 if(!watch.length)return rows;
 requireProof(Array.isArray(rows)&&rows.every(r=>r?.symbol===s.symbol),'danh sách lệnh sai mã');
 return rows.filter(r=>!watch.some(w=>watched(r,w)));
}
// Read-only projection for custody operations. Real exchange totals remain visible to
// new-entry/reversal preflight and on the dashboard.
export async function custodyAccount(s,e,account){
 if(e?.adoption)assertAdoptedBinding(s,e);
 if((!e?.adoption?.watch?.length&&!s.adoptedEntries)||(!account.openOrders&&!account.openAlgos))return account;
 const [orders,algos]=await Promise.all([s.api.get('/fapi/v1/openOrders',{symbol:s.symbol}),s.api.get('/fapi/v1/openAlgoOrders',{symbol:s.symbol})]);
 requireProof(account.openOrders===orders?.length&&account.openAlgos===algos?.length,'Binance đang cập nhật lệnh chờ');
 return {...account,openOrders:onlyWatchedEntriesRemoved(s,e,orders).length,openAlgos:onlyWatchedEntriesRemoved(s,e,algos).length};
}
async function knownReductionIds(s,cp,trades){
 const e=cp.entry,orders=new Set();
 if(!trades.length)return orders;
 const pending=read(s.intentPath);
 for(const f of [...Object.values(cp.stepStop?.manualFills||{}),...(pending?.protectivePartialFills||[]),pending?.protectiveExitFill].filter(Boolean)){
  if(!trades.some(t=>String(t.orderId)===String(f.orderId)))continue;
  const o=await s.api.get('/fapi/v1/order',{symbol:s.symbol,orderId:f.orderId});
  requireProof(o?.symbol===s.symbol&&String(o.orderId)===String(f.orderId)&&o.clientOrderId===f.clientId&&
   o.positionSide==='BOTH'&&o.side===(sign(e)>0?'SELL':'BUY')&&[true,'true'].includes(o.reduceOnly),'lệnh giảm vị thế khác biên nhận OCC');
  orders.add(String(o.orderId));
 }
 for(const leg of [cp.stop,...cp.tps||[]].filter(Boolean)){
  const o=await s.api.get('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:leg.id});
  requireProof(o?.symbol===s.symbol&&String(o.algoId)===String(leg.id)&&o.clientAlgoId===leg.clientId&&
   o.positionSide==='BOTH'&&o.side===(sign(e)>0?'SELL':'BUY'),'không xác minh được định danh Algo đã quản lý');
  if(id(o.actualOrderId)&&Number(o.actualOrderId)>0)orders.add(String(o.actualOrderId));
 }
 return orders;
}
export async function verifyAdoptedExposure(s,cp,account,{allowWatch=false,watch=cp.entry.adoption.watch||[]}={}){
 const e=cp.entry;assertAdoptedBinding(s,e);
 requireProof(account?.symbol===s.symbol&&account.positionSourcesAgree===true&&account.positionBTC===account.accountPositionBTC&&
  account.dualSidePosition===false,'số lượng One-way trên hai nguồn Binance chưa khớp');
 const trades=await readSince(s,e),reductions=await knownReductionIds(s,cp,trades);
 let signed=sign(e)*e.qty,watchedFill=false;
 for(const t of trades){
  const w=allowWatch&&watch.find(w=>w.orderId!=null&&String(w.orderId)===String(t.orderId)&&w.side===t.side);
  if(w)watchedFill=true;
  else if(!reductions.has(String(t.orderId))||t.side!==(sign(e)>0?'SELL':'BUY')){
   const err=Error('Nhận quản lý vị thế: có giao dịch khác sau khi nhận vị thế');
   err.code='OCC_ADOPTION_EXTERNAL_FILL';throw err;
  }
  signed+=(t.side==='BUY'?1:-1)*Number(t.qty);
  if(!w)requireProof(sign(e)*signed>=-s.filters.stepSize*1e-6,'lượt khớp vượt quá vị thế đã nhận');
 }
 requireProof(near(s,signed,account.positionBTC)&&(!account.positionBTC||watchedFill||
  Math.abs(Number(account.entryPrice)-e.entryPrice)<s.filters.tickSize*0.50001),'vị thế đã thay đổi; chờ Binance đồng bộ lượt khớp');
 return {last:trades.length?tailRow(trades.reduce((a,b)=>BigInt(a.id)>BigInt(b.id)?a:b)):e.adoption.cursor,watchedFill};
}
async function assertReplaceable(s,prior,cp){
 requireProof(!s.pendingLimit&&!s.hasPendingStepStop()&&!cp?.inFlight&&!cp?.cleanup,'còn thao tác OCC đang chờ xác nhận');
 requireProof(!prior||['IDLE','CLEARED','PROTECTED','ENTRY_ACK','LIMIT_FILLED'].includes(prior.phase),'lần gửi/hủy trước chưa có kết quả ('+prior?.phase+')');
 if(prior&&['ENTRY_ACK','LIMIT_FILLED'].includes(prior.phase)){
  const o=await s.api.get('/fapi/v1/order',{symbol:s.symbol,orderId:prior.orderId});
  requireProof(o?.symbol===s.symbol&&o.positionSide==='BOTH'&&o.clientOrderId===prior.clientId&&
   String(o.orderId)===String(prior.orderId)&&['FILLED','CANCELED','EXPIRED','REJECTED'].includes(o.status),'lệnh vào cũ có thể còn khớp thêm');
 }
}
async function freshAccount(s){
 const a=await s.inspect();
 requireProof(s.busy&&s.environment==='production'&&a.symbol===s.symbol&&a.canTrade&&
  a.dualSidePosition===false&&a.positionSourcesAgree===true&&a.accountPositionBTC===a.positionBTC,'chưa xác nhận được vị thế Binance One-way');
 return a;
}
async function baseline(s,watch,assertCurrent){
 const cursor=await latest(s),at=s.api.exchangeNow();
 const a=await freshAccount(s);
 requireProof(a.positionBTC!==0&&positive(a.entryPrice)&&sameTail(cursor,await latest(s)),'vị thế đang chuyển trạng thái');
 assertCurrent();
 const clientPrefix=(s.symbol==='BTCUSDT'?'OCCBTC-':'OCCM-')+randomBytes(7).toString('hex');
 return {symbol:s.symbol,orderId:'ADOPT-'+clientPrefix,clientPrefix,side:a.positionBTC>0?'LONG':'SHORT',qty:Math.abs(a.positionBTC),
  entryPrice:Number(a.entryPrice),adoption:{version:1,key:fingerprint(s),at,cursor,watch,settings:{...s.config},exits:[]}};
}
export function adoptedProtectionPlan(s,entry){
 const adoption=entry.adoption;
 return protectionRequests({symbol:s.symbol,side:entry.side,entryPrice:entry.entryPrice,filledQty:entry.qty,
  stepSize:s.filters.stepSize,tickSize:s.filters.tickSize,clientPrefix:entry.clientPrefix,
  adoptedPlan:{minQty:s.filters.minQty,quantities:adoption.quantities,stopPrice:adoption.stopPrice}},adoption.settings);
}
export async function adoptExchangePosition(s,{account,watch=[],assertCurrent=()=>{},explicit=false,allowRebase=false,continuation=null}={}){
 requireProof(s.busy&&s.environment==='production'&&s.api,'cần phiên đang xác minh AUTO');
 if(hasAdoptionTransfer(s))return resumeAdoptionTransfer(s,{assertCurrent});
 const disk=new ProtectionCheckpoint(s.protectionPath),cp=disk.load(),old=read(s.intentPath);
 await assertReplaceable(s,old,cp);
 // Selecting an unrelated resting entry must preserve the already-earned
 // stop and consumed TP legs of a still-verifiable native OCC trade.
 if(watch.length&&!allowRebase&&cp?.phase==='PROTECTED'&&!cp.entry?.adoption&&
    s.canResumeManagedPosition()&&account&&Math.sign(account.positionBTC)===sign(cp.entry)&&
    Math.abs(account.positionBTC)<=Number(cp.entry.qty)+s.filters.stepSize*1e-6&&
    Math.abs(Number(account.entryPrice)-Number(cp.entry.entryPrice))<=s.filters.tickSize*0.50001){
  const saved=await s.verifyManagedPositionForResume({monitorOnly:true,account});
  assertCurrent();s.activeProtection=saved;s.previousProtection=null;s.halted=false;s.error=null;
  s.observeExistingOnly=!s.armed;s.recoveryStatus='monitoring';
  return {status:'protected',orderId:saved.entry.orderId};
 }
 if(!continuation&&cp?.entry?.adoption&&cp.phase==='PROTECTED'){
  const a=await freshAccount(s);
  try{
   const checked=await verifyAdoptedExposure(s,cp,a,{allowWatch:true,watch});
   if(!checked.watchedFill){
    s.activeProtection=cp;s.previousProtection=null;
    await s.verifyManagedPositionForResume({monitorOnly:true,account:a});
    return {status:'protected',orderId:cp.entry.orderId};
   }
  }catch(error){if(!explicit||error.code!=='OCC_ADOPTION_EXTERNAL_FILL')throw error;}
 }
 const entry=await baseline(s,watch,assertCurrent);
 if(continuation){entry.continuation=continuation;continuationAlias(s,entry.clientPrefix,continuation.root);}
 if(allowRebase&&cp?.phase==='PROTECTED'&&cp.entry.side===entry.side&&
    (cp.stop?.step||cp.entry.adoption?.stopPrice)){
  const prior=cp.stop.triggerPrice,base=liveTargets(entry.entryPrice,entry.side,entry.adoption.settings).stop;
  entry.adoption.stopPrice=entry.side==='LONG'?Math.max(prior,base):Math.min(prior,base);
 }
 if(account)requireProof(near(s,entry.qty,Math.abs(account.positionBTC))&&
  sign(entry)===Math.sign(account.positionBTC)&&Number(account.entryPrice)===entry.entryPrice,'vị thế đã đổi khi bật AUTO');
 const record={version:1,entry,state:{},previous:{checkpoint:cp,intent:old}};
 write(journal(s),record);
 s.halted=true;s.needsProtectionAudit=true;
 s.log('ADOPTION_STARTED',s.symbol+' · Nhận quản lý '+entry.side+' '+entry.qty+' theo giá vốn '+entry.entryPrice);
 return resumeAdoptionTransfer(s,{assertCurrent});
}
// Resolve all orders possibly submitted before a crash before changing the baseline.
async function transferReductions(s,record,plan){
 const {entry,state}=record,refs=new Map(),reductions=new Map();
 const roleFor=ref=>plan.tps.find(p=>ref.type===p.type&&ref.trigger===Number(p.triggerPrice))?.clientAlgoId.split('-').at(-1);
 for(const ref of state.captured||[])refs.set(ref.kind+ref.id,{ref,role:roleFor(ref)});
 for(const [role,ref] of Object.entries(state.created||{}))refs.set(ref.kind+ref.id,{ref,role});
 if(state.pending){const {ref,role}=state.pending;refs.set(ref.kind+(ref.id??ref.clientId),{ref,role});}
 for(const {ref,role} of refs.values()){
  const algo=ref.kind==='algo',path=algo?'/fapi/v1/algoOrder':'/fapi/v1/order';
  const params=algo?(ref.id?{algoId:ref.id}:{clientAlgoId:ref.clientId}):(ref.id?{orderId:ref.id}:{origClientOrderId:ref.clientId});
  const o=await s.api.get(path,{symbol:s.symbol,...params});
  requireProof(o?.symbol===s.symbol&&o.positionSide==='BOTH'&&o.side===ref.side&&
   (algo?o.clientAlgoId:o.clientOrderId)===ref.clientId&&(!ref.id||String(algo?o.algoId:o.orderId)===ref.id)&&
   ([true,'true'].includes(o.closePosition)||[true,'true'].includes(o.reduceOnly)),'chưa xác minh được lệnh thoát của lần bàn giao');
  if(algo&&['TRIGGERING','TRIGGERED'].includes(o.algoStatus)&&!(Number(o.actualOrderId)>0))
   throw Error('Đợi lệnh thoát đang kích hoạt xác nhận lệnh khớp');
  const orderId=algo?o.actualOrderId:o.orderId;
  if(Number(orderId)>0){
   if(algo){
    const child=await s.api.get('/fapi/v1/order',{symbol:s.symbol,orderId});
    requireProof(child?.symbol===s.symbol&&String(child.orderId)===String(orderId)&&child.positionSide==='BOTH'&&
     child.side===o.side&&['FILLED','CANCELED','EXPIRED','EXPIRED_IN_MATCH','REJECTED'].includes(child.status),
     'lệnh thực thi đang khớp, chờ Binance xác nhận khối lượng còn lại');
   }
   reductions.set(String(orderId),role);
  }
 }
 for(const r of record.receipts||[])reductions.set(String(r.orderId),r.role);
 return reductions;
}
async function rebaseTransfer(s,record,account,assertCurrent){
 const {entry}=record,plan=adoptedProtectionPlan(s,entry),trades=await readSince(s,entry);
 const reductions=await transferReductions(s,record,plan);
 const watch=[...entry.adoption.watch];
 for(const w of entry.adoption.watch.filter(w=>w.algoId)){
  const row=await s.api.get('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:w.algoId});
  requireProof(row?.symbol===s.symbol&&row.positionSide==='BOTH'&&String(row.algoId)===String(w.algoId)&&
   row.clientAlgoId===w.clientAlgoId&&row.side===w.side,'không xác minh được lệnh điều kiện đã nhận');
  if(Number(row.actualOrderId)>0&&!watch.some(item=>String(item.orderId)===String(row.actualOrderId))){
   const child=await s.api.get('/fapi/v1/order',{symbol:s.symbol,orderId:row.actualOrderId});
   requireProof(child?.symbol===s.symbol&&child.positionSide==='BOTH'&&String(child.orderId)===String(row.actualOrderId)&&
    typeof child.clientOrderId==='string'&&child.side===w.side,'chưa xác minh được lệnh thực thi của lệnh chờ');
   watch.push({orderId:String(child.orderId),clientId:child.clientOrderId,side:w.side});
  }
 }
 const parts=[...plan.qtys],taken=[0,0,0];
 let signed=sign(entry)*entry.qty,hasEntry=false,unallocated=false;
 for(const t of trades){
  const w=watch.find(w=>w.orderId!=null&&String(w.orderId)===String(t.orderId)&&w.side===t.side);
  if(w){
   const o=await s.api.get('/fapi/v1/order',{symbol:s.symbol,orderId:w.orderId});
   requireProof(o?.symbol===s.symbol&&o.positionSide==='BOTH'&&o.side===w.side&&o.clientOrderId===w.clientId&&
    String(o.orderId)===String(w.orderId),'lệnh chờ đã khớp khác lệnh đã nhận');
   hasEntry=true;
  }else{
   requireProof(reductions.has(String(t.orderId))&&t.side===(sign(entry)>0?'SELL':'BUY'),'có giao dịch ngoài các lệnh đã nhận quản lý');
   const role=reductions.get(String(t.orderId));
   if(/^TP[123]$/.test(role))taken[Number(role.slice(2))-1]+=Number(t.qty);
   else unallocated=true;
  }
  signed+=(t.side==='BUY'?1:-1)*Number(t.qty);
 }
 const end=trades.length?tailRow(trades.reduce((a,b)=>BigInt(a.id)>BigInt(b.id)?a:b)):entry.adoption.cursor;
 requireProof(trades.length&&near(s,signed,account.positionBTC)&&sameTail(end,await latest(s)),'vị thế thay đổi nhưng lượt khớp chưa đồng bộ');
 const next=await baseline(s,watch,assertCurrent);
 requireProof(near(s,next.qty,Math.abs(signed))&&sign(next)===Math.sign(signed)&&sameTail(next.adoption.cursor,end),'vị thế lại thay đổi');
 next.adoption.settings=entry.adoption.settings;
 if(entry.continuation){next.continuation=entry.continuation;continuationAlias(s,next.clientPrefix,entry.continuation.root);}
 if(!hasEntry&&!unallocated&&taken.every((q,i)=>q<=parts[i]+s.filters.stepSize*1e-6)){
  next.adoption.quantities=parts.map((q,i)=>Math.max(0,Number((q-taken[i]).toFixed(12))));
  const settled=new Set(entry.adoption.settledTargets||[]);
  for(let i=0;i<3;i++)if(parts[i]>0&&near(s,taken[i],parts[i]))settled.add('TP'+(i+1));
  next.adoption.settledTargets=[...settled];
  if(next.adoption.settings.stepStopEnabled&&settled.has('TP1')){
   const levels=liveTargets(entry.entryPrice,entry.side,next.adoption.settings);
   next.adoption.stopPrice=bufferedEntryStop(settled.has('TP2')?levels.tp1:entry.entryPrice,entry.side,next.adoption.settings.stepStopBufferPct??0);
  }
 }
 record.entry=next;record.state={};record.market=null;record.receipts=[];
 write(journal(s),record);
 s.log('ADOPTION_REBASED',s.symbol+' · Đã đối chiếu lượt khớp trong khi nhận vị thế; còn '+next.qty);
}
export async function resumeAdoptionTransfer(s,{assertCurrent=()=>{},changesRemaining=3}={}){
 const record=read(journal(s));requireProof(record?.version===1&&s.busy,'thiếu hồ sơ bàn giao');
 const {entry}=record;assertAdoptedBinding(s,entry);
 const disk=new ProtectionCheckpoint(s.protectionPath),save=state=>{record.state=state;write(journal(s),record);};
 let a=await freshAccount(s);
 const verifyPosition=async()=>{
  const fresh=await freshAccount(s);
  requireProof(fresh.positionBTC===sign(entry)*entry.qty&&Number(fresh.entryPrice)===entry.entryPrice&&
   sameTail(await latest(s),entry.adoption.cursor),'khối lượng hoặc giao dịch thay đổi trong khi bàn giao');
  assertCurrent();return fresh;
 };
 const verifyFlat=async()=>{
  const fresh=await freshAccount(s);requireProof(fresh.positionBTC===0,'chưa xác nhận FLAT');
  assertCurrent();return fresh;
 };
 const settle=async(role,request)=>{
  const {settleAdoptionTarget}=await import('./futures-adopt-market.mjs');
  const receipt=await settleAdoptionTarget(s,{entry,role,request,state:record.market||null,
   save:market=>{record.market=market;write(journal(s),record);},verifyPosition});
  if(receipt){
   record.receipts=[...(record.receipts||[]),receipt];record.market=null;write(journal(s),record);
   try{s.registerRealOrder({orderId:receipt.orderId,groupId:entry.clientPrefix,clientId:receipt.clientId,role,side:receipt.side});}
   catch(error){s.log('HISTORY_ERROR',s.symbol+' · '+error.message);}
  }
  return receipt;
 };
 if(record.market){
  await settle(record.market.role,record.market.request);
  a=await freshAccount(s);
 }
 if(a.positionBTC===0){
  await verifyFlat();await verifyFlat();
  await cleanupAdoptedExits(s,{entry,state:record.state,save,verifyFlat});
  await verifyFlat();s.clearClosedProtection(0);unlinkSync(journal(s));return {status:'clean'};
 }
 if(a.positionBTC!==sign(entry)*entry.qty||Number(a.entryPrice)!==entry.entryPrice||
    !sameTail(await latest(s),entry.adoption.cursor)){
  await rebaseTransfer(s,record,a,assertCurrent);
  if(changesRemaining>0)return resumeAdoptionTransfer(s,{assertCurrent,changesRemaining:changesRemaining-1});
  throw Error(s.symbol+' · Khối lượng liên tục thay đổi, tiếp tục đối soát SL/TP');
 }
 const plan=adoptedProtectionPlan(s,entry);
 await verifyPosition();
 let protection;
 try{protection=await syncAdoptedExits(s,{entry,plan,state:record.state,save,verifyPosition});}
 catch(error){
  if(error.code==='OCC_ADOPT_TRIGGER_REACHED'){
   const receipt=await settle(error.role,error.request);
   if(receipt&&changesRemaining>0)return resumeAdoptionTransfer(s,{assertCurrent,changesRemaining:changesRemaining-1});
  }
  throw error;
 }
 const {stop,tps}=protection;

 entry.adoption.exits=[stop,...tps].filter(l=>l.adopted).map(({role,id,clientId})=>({role,id,clientId}));
 await verifyPosition();
 const managed={phase:'PROTECTED',entry,stop,tps,inFlight:null,halted:false};
 disk.save(managed);
 s.saveIntent({phase:'PROTECTED',clientId:entry.clientPrefix,orderId:entry.orderId});
 s.activeProtection=managed;s.previousProtection=null;
 // Persisted exchange legs allow ordinary reconciliation to resolve subsequent changes.
 unlinkSync(journal(s));
 await s.verifyManagedPositionForResume({monitorOnly:true});
 s.halted=false;s.error=null;s.needsProtectionAudit=false;s.recoveryStatus='monitoring';s.observeExistingOnly=!s.armed;
 s.log('ADOPTION_PROTECTED',s.symbol+' · Đã nhận vị thế và xác minh SL/TP trên Binance');
 return {status:'protected',orderId:entry.orderId};
}
