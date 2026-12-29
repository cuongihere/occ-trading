// One additional MARKET order per durable intent. Never retry an entry mutation.
// Net-position protection uses the existing journaled adoption/exit transfer.
import {existsSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {createHash,randomBytes} from 'node:crypto';
import {floorStep,validateLiveConfig,splitTakeProfitLots} from './futures-sizing.mjs';
import {adoptExchangePosition,hasAdoptionTransfer,resumeAdoptionTransfer} from './futures-adopt-position.mjs';
import {matchesManagedStop} from './futures-managed-stop.mjs';
import {definitiveRejection} from './futures-protection-orchestrator.mjs';

const path=s=>s.intentPath+'.continuation';
const historyPath=s=>s.intentPath+'.continuation-history';
const read=p=>existsSync(p)?JSON.parse(readFileSync(p,'utf8')):null;
const write=(p,r)=>{writeFileSync(p+'.tmp',JSON.stringify(r),{mode:0o600,flush:true});renameSync(p+'.tmp',p);};
const ensure=(ok,why)=>{if(!ok)throw Error('Tiếp diễn: '+why);};
const yes=x=>x===true||x==='true';
const numeric=x=>/^[1-9]\d*$/.test(String(x??''));
const terminal=new Set(['FILLED','CANCELED','EXPIRED','EXPIRED_IN_MATCH','REJECTED']);
const active=new Set(['NEW','ACCEPTED','PENDING_NEW']);
const entryRejected=e=>/Binance POST \/fapi\/v1\/order HTTP 4\d\d \(code -(?:1111|2010|2019|2022|4003|4004|4005|4023|4164)\)/.test(e.message);
const owner=s=>createHash('sha256').update(s.api.key).digest('hex');
const sign=side=>side==='LONG'?1:-1;
const closeSide=side=>side==='LONG'?'SELL':'BUY';
const near=(s,a,b)=>Math.abs(a-b)<=s.filters.stepSize*1e-6;
export const hasContinuation=s=>existsSync(path(s));
export const continuationHistory=s=>read(historyPath(s))||{aliases:{},attempts:{}};
export function continuationAlias(s,prefix,root){
 const h=continuationHistory(s);
 ensure(!h.aliases[prefix]||h.aliases[prefix]===root,'nhóm lịch sử không khớp');
 h.aliases[prefix]=root;write(historyPath(s),h);
}
async function tail(s){
 const rows=await s.api.get('/fapi/v1/userTrades',{symbol:s.symbol,limit:1});
 ensure(Array.isArray(rows)&&rows.length===1&&rows[0].symbol===s.symbol&&numeric(rows[0].id)&&numeric(rows[0].orderId),'chưa xác minh lịch sử khớp');
 return {id:String(rows[0].id),orderId:String(rows[0].orderId)};
}
const sameTail=(a,b)=>a.id===b.id&&a.orderId===b.orderId;
function accountOK(s,a){
 ensure(a?.symbol===s.symbol&&a.canTrade&&a.dualSidePosition===false&&a.positionSourcesAgree===true&&
  a.positionBTC===a.accountPositionBTC&&a.marginType==='ISOLATED'&&a.leverage===s.config.leverage,
  'vị thế, chế độ Isolated hoặc đòn bẩy chưa đồng nhất trên Binance');
}
async function guardRow(s,r){
 const g=r.guard;
 const row=await s.api.get('/fapi/v1/algoOrder',{symbol:s.symbol,...(g.id?{algoId:g.id}:{clientAlgoId:g.clientId})});
 ensure(row?.symbol===s.symbol&&row.positionSide==='BOTH'&&row.side===closeSide(r.side)&&
  row.clientAlgoId===g.clientId&&(!g.id||String(row.algoId)===g.id)&&numeric(row.algoId)&&
  (row.orderType||row.type)==='STOP_MARKET'&&yes(row.closePosition)&&row.workingType==='CONTRACT_PRICE'&&
  Number(row.triggerPrice)===g.triggerPrice,'SL phủ tổng vị thế khác biên nhận');
 return row;
}
async function discardPrepared(s,r){
 if(r.guard&&!r.guard.rejected&&!r.guard.id){
  r.guard.id=String((await guardRow(s,r)).algoId);write(path(s),r);
 }
 const initial=await s.inspect();accountOK(s,initial);
 if(initial.positionBTC===0)return finishFlat(s,r,{orderId:'0',executedQty:0,side:r.side==='LONG'?'BUY':'SELL'});
 if(r.guard&&!r.guard.rejected){
  const row=await guardRow(s,r);
  if(!['CANCELED','CANCELLED','REJECTED','EXPIRED'].includes(row.algoStatus)){
   ensure(active.has(row.algoStatus),'SL đang kích hoạt, chờ đối soát');
   const a=await s.inspect();accountOK(s,a);
   const old=await s.api.get('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:r.before.stop.id});
   ensure(Math.sign(a.positionBTC)===sign(r.side)&&Math.abs(a.positionBTC)<=Math.abs(r.beforeQty)&&
    old.symbol===s.symbol&&old.positionSide==='BOTH'&&old.side===closeSide(r.side)&&active.has(old.algoStatus)&&
    Number(old.triggerPrice)===r.before.stop.triggerPrice&&matchesManagedStop(old,r.before.stop,Math.abs(a.positionBTC)),
    'chưa xác minh được SL cũ trước khi dọn SL tạm');
   ensure(!r.guard.cancelAt||s.api.exchangeNow()-r.guard.cancelAt>15000,'đợi kết quả hủy SL tạm');
   r.guard.cancelAt=s.api.exchangeNow();write(path(s),r);
   await s.api.del('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:row.algoId});
   ensure(['CANCELED','CANCELLED'].includes((await guardRow(s,r)).algoStatus),'chưa xác nhận hủy SL tạm');
  }
 }
 const saved=await s.verifyManagedPositionForResume({monitorOnly:true});
 s.activeProtection=saved;s.previousProtection=null;
 unlinkSync(path(s));
 s.halted=false;s.error=null;s.recoveryStatus='monitoring';
 s.log('CONTINUATION_CANCELLED','Không thêm khối lượng; giữ bộ SL/TP trước đó.');
 return {status:'protected'};
}
async function verifyAddedExposure(s,r,order){
 const rows=await s.api.get('/fapi/v1/userTrades',{symbol:s.symbol,fromId:r.cursor.id,limit:1000});
 ensure(Array.isArray(rows)&&rows.length<1000&&rows.some(t=>String(t.id)===r.cursor.id&&String(t.orderId)===r.cursor.orderId)&&
  rows.every(t=>t.symbol===s.symbol&&t.positionSide==='BOTH'&&numeric(t.id)&&numeric(t.orderId)&&['BUY','SELL'].includes(t.side)&&Number(t.qty)>0)&&
  new Set(rows.map(t=>String(t.id))).size===rows.length,'lịch sử khớp chưa đầy đủ');
 const fills=rows.filter(t=>BigInt(t.id)>BigInt(r.cursor.id));
 const reductions=new Set();
 for(const ref of [r.before.stop,...r.before.tps,r.guard].filter(Boolean)){
  if(!ref.id)continue;
  const a=await s.api.get('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:ref.id});
  ensure(a?.symbol===s.symbol&&a.positionSide==='BOTH'&&a.side===closeSide(r.side)&&String(a.algoId)===String(ref.id)&&
   a.clientAlgoId===ref.clientId&&(yes(a.reduceOnly)||yes(a.closePosition)),'lệnh bảo vệ cũ khác hồ sơ');
  if(numeric(a.actualOrderId)){
   const child=await s.api.get('/fapi/v1/order',{symbol:s.symbol,orderId:a.actualOrderId});
   ensure(child?.symbol===s.symbol&&String(child.orderId)===String(a.actualOrderId)&&child.positionSide==='BOTH'&&
    child.side===closeSide(r.side)&&terminal.has(child.status),'lệnh thoát vẫn đang khớp');
   reductions.add(String(a.actualOrderId));
  }else ensure(!['TRIGGERING','TRIGGERED'].includes(a.algoStatus),'SL/TP đang kích hoạt');
 }
 let quantity=r.beforeQty,added=0;
 for(const t of fills){
  if(String(t.orderId)===String(order.orderId)){
   ensure(t.side===order.side,'lượt khớp vào thêm sai chiều');added+=Number(t.qty);
  }else ensure(reductions.has(String(t.orderId))&&t.side===closeSide(r.side),'có giao dịch ngoài OCC trong lúc vào thêm');
  quantity+=(t.side==='BUY'?1:-1)*Number(t.qty);
 }
 ensure(near(s,added,Number(order.executedQty)),'khối lượng lệnh thêm chưa khớp lịch sử');
 const a=await s.inspect();accountOK(s,a);
 const last=rows.reduce((a,b)=>BigInt(a.id)>BigInt(b.id)?a:b);
 ensure(near(s,quantity,a.positionBTC)&&sameTail({id:String(last.id),orderId:String(last.orderId)},await tail(s)),
  'vị thế tổng đang chờ đồng bộ lượt khớp');
 ensure((a.positionBTC===0||Math.sign(a.positionBTC)===sign(r.side)&&Number(a.entryPrice)>0)&&!a.openOrders,'vị thế đã đổi chiều hoặc còn lệnh chờ');
 return a;
}
async function finishFlat(s,r,o){
 const known=[r.before.stop,...r.before.tps,r.guard].filter(x=>x?.id);
 // The original stop may have executed after the additional fill. Prove all
 // fills on each pass, then retire only these exact owned exits.
 for(let pass=0;pass<known.length+2;pass++){
  const a=await verifyAddedExposure(s,r,o);ensure(a.positionBTC===0,'vị thế không còn FLAT');
  const open=await s.api.get('/fapi/v1/openAlgoOrders',{symbol:s.symbol});
  ensure(Array.isArray(open)&&open.length===a.openAlgos&&open.every(row=>known.some(ref=>
   String(row.algoId)===String(ref.id)&&row.clientAlgoId===ref.clientId)&&row.symbol===s.symbol&&
   row.positionSide==='BOTH'&&row.side===closeSide(r.side)&&(yes(row.reduceOnly)||yes(row.closePosition))),
   'có lệnh ngoài hồ sơ tiếp diễn khi dọn vị thế đóng');
  if(!open.length){s.clearClosedProtection(0);unlinkSync(path(s));return {status:'clean'};}
  const row=open[0];ensure(active.has(row.algoStatus),'lệnh thoát đang kích hoạt');
  ensure(!r.cancel||r.cancel.id!==String(row.algoId)||s.api.exchangeNow()-r.cancel.at>15000,'đợi kết quả hủy lệnh thoát');
  r.cancel={id:String(row.algoId),at:s.api.exchangeNow()};write(path(s),r);
  await s.api.del('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:row.algoId});
  const terminalRow=await s.api.get('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:row.algoId});
  ensure(terminalRow?.clientAlgoId===row.clientAlgoId&&String(terminalRow.algoId)===String(row.algoId)&&
   ['CANCELED','CANCELLED'].includes(terminalRow.algoStatus),'chưa xác nhận hủy lệnh thoát');
 }
 throw Error('Tiếp diễn: chờ dọn lệnh thoát còn lại');
}
export async function recoverContinuation(s){
 const r=read(path(s));ensure(r&&r.version===1&&r.symbol===s.symbol&&r.key===owner(s)&&s.busy,'hồ sơ khác tài khoản hoặc mã');
 ensure(JSON.stringify(validateLiveConfig(r.settings))===JSON.stringify(s.config),'cấu hình thay đổi khi đang đối soát');
 if(['PREPARING','READY'].includes(r.phase))return discardPrepared(s,r);
 if(hasAdoptionTransfer(s)){
  const result=await resumeAdoptionTransfer(s);
  unlinkSync(path(s));s.log('CONTINUATION_PROTECTED','Đã đối soát vị thế tổng và bộ SL/TP mới.');return result;
 }
 const completed=s.activeProtection||s.previousProtection;
 if(completed?.entry?.continuation?.operationId===r.clientId){
  s.activeProtection=completed;s.previousProtection=null;
  await s.verifyManagedPositionForResume({monitorOnly:true});unlinkSync(path(s));
  s.halted=false;s.error=null;return {status:'protected'};
 }
 let o;
 try{o=await s.api.get('/fapi/v1/order',{symbol:s.symbol,origClientOrderId:r.clientId});}
 catch(error){
  if(r.rejected&&s.api.exchangeNow()-r.sentAt>15000&&/\(code -2013\)/.test(error.message))return discardPrepared(s,r);
  throw error;
 }
 ensure(o?.symbol===s.symbol&&o.positionSide==='BOTH'&&o.clientOrderId===r.clientId&&numeric(o.orderId)&&
  o.type==='MARKET'&&o.side===(r.side==='LONG'?'BUY':'SELL')&&!yes(o.reduceOnly)&&!yes(o.closePosition)&&
  Number(o.origQty)===r.quantity&&Number.isFinite(Number(o.executedQty))&&Number(o.executedQty)>=0&&Number(o.executedQty)<=r.quantity,
  'lệnh thêm không khớp định danh đã lưu');
 ensure(terminal.has(o.status),'lệnh thêm chưa kết thúc; không gửi lại, giữ SL phủ tổng');
 if(Number(o.executedQty)===0)return discardPrepared(s,r);
 const account=await verifyAddedExposure(s,r,o);
 if(account.positionBTC===0)return finishFlat(s,r,o);
 r.phase='REBASE';write(path(s),r);
 try{s.registerRealOrder({orderId:o.orderId,groupId:r.root,clientId:r.clientId,role:'ENTRY',side:o.side});}
 catch(e){s.log('HISTORY_FAILED',e.message);}
 const continuation={count:r.count,operationId:r.clientId,lastBarTime:r.barTime,root:r.root};
 const result=await adoptExchangePosition(s,{account,explicit:true,continuation,
  assertCurrent:()=>ensure(s.api?.key&&owner(s)===r.key,'kết nối đã thay đổi')});
 unlinkSync(path(s));
 s.log('CONTINUATION_PROTECTED',`Đã thêm ${o.executedQty}; vị thế tổng ${Math.abs(account.positionBTC)}, entry ${account.entryPrice}. Đặt lại chu kỳ TP và SL (${r.count}/${s.config.continuationMaxAdds}).`);
 return result;
}
export async function addContinuation(s,signal,quoteProvider,dispatchGuard){
 const existing=s.activeProtection;
 const blocked=!s.config.continuationEnabled?'Tiếp diễn OFF':signal.eligible!==true||signal.symbol!==s.symbol?'Tín hiệu chưa đủ điều kiện':!existing?'Không có vị thế OCC đang quản lý':
  existing.entry.side!==signal.side?'Khác chiều vị thế hiện tại':
  s.config.side!=='BOTH'&&s.config.side!==signal.side?'Chiều bị tắt trong cấu hình':
  (existing.entry.continuation?.count||0)>=s.config.continuationMaxAdds?'Đã đủ số lần thêm':null;
 if(blocked){s.log('CONTINUATION_SKIPPED',blocked);return;}
 const root=existing.entry.continuation?.root||existing.entry.clientPrefix;
 const h=continuationHistory(s);
 if(!Number.isSafeInteger(signal.barTime)||signal.barTime<0||signal.barTime<=(h.attempts[root]??-1)){
  s.log('CONTINUATION_SKIPPED','Nhịp tiếp diễn đã xử lý hoặc sai thời gian');return;
 }
 const api=s.api,epoch=s.armEpoch;
 const guard=()=>{
  ensure(s.api===api&&s.armed&&s.armEpoch===epoch&&!s.halted,'AUTO hoặc kết nối đã thay đổi');
  dispatchGuard?.();
  const q=quoteProvider?.(),age=Date.now()-Number(q?.lastReceivedAt);
  ensure(q?.symbol===s.symbol&&q.live===true&&Number.isFinite(q.lastPrice)&&q.lastPrice>0&&
   Number.isFinite(age)&&age>=-3000&&age<=5000,'cần giá trực tiếp mới trong 5 giây');
  return q.lastPrice;
 };
 s.busy=true;
 try{
  guard();
  await s.verifyManagedPositionForResume({monitorOnly:true});
  const cursor=await tail(s),a=await s.inspect();accountOK(s,a);
  ensure(s.activeProtection===existing&&Math.sign(a.positionBTC)===sign(signal.side)&&!a.openOrders&&!a.hasOtherPositions,'vị thế thay đổi hoặc có vị thế ngoài quản lý OCC');
  const price=guard(),margin=s.config.continuationMarginUSDT;
  const qty=floorStep(margin*s.config.leverage/price,s.filters.stepSize),total=Number((Math.abs(a.positionBTC)+qty).toFixed(12));
  ensure(a.availableUSDT>=margin+Math.max(1,margin*.01),'không đủ số dư cho lần thêm');
  ensure(qty>=s.filters.minQty&&qty*price>=s.filters.minNotional&&total<=s.filters.maxQty&&
   splitTakeProfitLots(total,s.filters.stepSize,s.config).every(q=>q>=s.filters.minQty),'khối lượng hoặc các TP không đạt giới hạn Binance');
  ensure(sameTail(cursor,await tail(s)),'vị thế vừa có lượt khớp mới');
  const clientId=(s.symbol==='BTCUSDT'?'OCCBTC-':'OCCM-')+randomBytes(7).toString('hex');
  const r={version:1,phase:'PREPARING',symbol:s.symbol,key:owner(s),settings:{...s.config},clientId,root,
   side:signal.side,quantity:qty,beforeQty:a.positionBTC,beforePrice:a.entryPrice,before:structuredClone(existing),cursor,
   count:(existing.entry.continuation?.count||0)+1,barTime:signal.barTime};
  h.attempts[root]=signal.barTime;h.aliases[clientId]=root;write(historyPath(s),h);write(path(s),r);
  if(existing.stop.step!=null){
   r.guard={clientId:clientId+'-GSL',triggerPrice:existing.stop.triggerPrice};write(path(s),r);
   guard();
   try{
    const ack=await api.post('/fapi/v1/algoOrder',{symbol:s.symbol,algoType:'CONDITIONAL',positionSide:'BOTH',
     side:closeSide(r.side),type:'STOP_MARKET',workingType:'CONTRACT_PRICE',closePosition:'true',
     triggerPrice:String(r.guard.triggerPrice),clientAlgoId:r.guard.clientId});
    ensure(ack?.clientAlgoId===r.guard.clientId&&numeric(ack.algoId),'chưa xác minh ID SL phủ tổng');
    r.guard.id=String(ack.algoId);write(path(s),r);
   }catch(e){if(definitiveRejection(e)){r.guard.rejected=true;write(path(s),r);}throw e;}
   ensure(active.has((await guardRow(s,r)).algoStatus),'SL phủ tổng chưa hoạt động');
  }
  r.phase='READY';write(path(s),r);
  const fresh=await s.inspect();accountOK(s,fresh);
  ensure(near(s,fresh.positionBTC,a.positionBTC)&&fresh.entryPrice===a.entryPrice&&!fresh.openOrders&&!fresh.hasOtherPositions&&
   fresh.availableUSDT>=margin+Math.max(1,margin*.01)&&sameTail(cursor,await tail(s)),'vị thế hoặc số dư thay đổi trước khi gửi');
  const open=await api.get('/fapi/v1/openAlgoOrders',{symbol:s.symbol});
  const owned=[existing.stop,...existing.tps,r.guard].filter(Boolean);
  ensure(Array.isArray(open)&&open.length===fresh.openAlgos&&open.length===a.openAlgos+(r.guard?1:0)&&open.every(row=>{
   const ref=owned.find(l=>String(l.id)===String(row.algoId)&&l.clientId===row.clientAlgoId);
   return ref&&row.symbol===s.symbol&&row.positionSide==='BOTH'&&row.side===closeSide(r.side)&&
    active.has(row.algoStatus)&&Number(row.triggerPrice)===ref.triggerPrice;
  }),'SL/TP đã thay đổi trước khi gửi');
  const stop=r.guard?await guardRow(s,r):await api.get('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:existing.stop.id});
  ensure(active.has(stop.algoStatus)&&yes(stop.closePosition)&&stop.symbol===s.symbol&&stop.side===closeSide(r.side)&&
   (r.guard||matchesManagedStop(stop,existing.stop,total)),'chưa có SL phủ toàn bộ khối lượng sau thêm');
  guard();r.phase='ENTRY_SENDING';r.sentAt=api.exchangeNow();write(path(s),r);
  s.log('CONTINUATION_SENDING',`Vào thêm MARKET ${r.side} ${qty}; ký quỹ ${margin} USDT`,{clientId,quantity:qty,side:r.side});
  try{await api.post('/fapi/v1/order',{symbol:s.symbol,side:r.side==='LONG'?'BUY':'SELL',positionSide:'BOTH',
   type:'MARKET',quantity:String(qty),newClientOrderId:clientId,newOrderRespType:'RESULT'});}
  catch(e){if(entryRejected(e)){r.rejected=true;write(path(s),r);}throw e;}
  return await recoverContinuation(s);
 }catch(error){
  if(hasContinuation(s)){s.halted=true;s.error=error.message;s.recoveryStatus='auto_pending';s.log('CONTINUATION_PENDING',error.message);}
  else s.log('CONTINUATION_SKIPPED',error.message);
  throw error;
 }finally{s.busy=false;}
}
