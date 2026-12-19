import {isSameEntryRef,verifyAdoptedExposure,custodyAccount,onlyWatchedEntriesRemoved} from './futures-adopt-position.mjs';
// Ratchet the OCC STOP only after the exchange proves both the original position
// and the specific take-profit fill. The caller owns the per-symbol busy lock.
import {existsSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';
import {recordedProtectionLeg} from './futures-managed-stop.mjs';
import {liveTargets,roundTick,bufferedEntryStop} from './futures-sizing.mjs';

const active=new Set(['NEW','ACCEPTED','PENDING_NEW']);
const terminal=new Set(['CANCELED','EXPIRED','REJECTED','FINISHED']);
const expiredWindow=(s,stamp)=>Number.isSafeInteger(stamp)&&stamp>0&&s.api.exchangeNow()-stamp>15000;
const definiteRejection=new Set([-1111,-2010,-2021,-2022,-2026,-4003,-4004,-4005,-4014,-4023,-4130,-4164]);
function rejectedSubmission(error){
 const match=/Binance POST \/fapi\/v1\/algoOrder HTTP 4\d\d \(code (-\d+)\)/.exec(error.message);
 return Boolean(match&&definiteRejection.has(Number(match[1])));
}
const missingOrder=e=>/Binance GET \/fapi\/v1\/algoOrder HTTP 4\d\d \(code -2013\)/.test(e.message);
const phases=new Set(['SUBMITTING','CONFIRMED','CANCELLING','ROLLBACK','REJECTED']);
const id=x=>(typeof x==='string'||Number.isSafeInteger(x))&&/^[1-9]\d*$/.test(String(x));
const sameId=(a,b)=>id(a)&&id(b)&&String(a)===String(b);
const yes=x=>x===true||x==='true';
const no=x=>x===false||x==='false';
const positive=x=>['number','string'].includes(typeof x)&&Number.isFinite(Number(x))&&Number(x)>0;
const equal=(a,b)=>positive(a)&&positive(b)&&Number(a)===Number(b);
const closeSide=e=>e.side==='LONG'?'SELL':'BUY';
const prefix=e=>e.algoPrefix||e.clientPrefix;
const stepClientId=(e,stage)=>e.clientPrefix+'-SL'+stage;
const requireProof=(v,msg)=>{if(!v)throw Error('Dời SL: '+msg);};

export function readStepStopIntent(s){
 if(!s.stepStopPath||!existsSync(s.stepStopPath))return null;
 const state=JSON.parse(readFileSync(s.stepStopPath,'utf8'));
 requireProof(state?.version===1&&state.symbol===s.symbol&&phases.has(state.phase),'checkpoint chuyển SL không hợp lệ');
 return state;
}
function savePending(s,p){
 const tmp=s.stepStopPath+'.pending';
 writeFileSync(tmp,JSON.stringify(p),{mode:0o600,flush:true});renameSync(tmp,s.stepStopPath);
}
function finishPending(s){unlinkSync(s.stepStopPath);}
function saveProtection(s,record){
 new ProtectionCheckpoint(s.protectionPath).save(record);
 if(s.activeProtection)s.activeProtection=record;
 if(s.previousProtection)s.previousProtection=record;
}
function loadOwned(s){
 const cp=new ProtectionCheckpoint(s.protectionPath).load(),e=cp?.entry;
 const managed=s.activeProtection||s.previousProtection;
 const intent=existsSync(s.intentPath)?JSON.parse(readFileSync(s.intentPath,'utf8')):null;
 const name=s.symbol==='BTCUSDT'?/^OCCBTC-[a-f0-9]{14}$/:/^OCCM-[a-f0-9]{14}$/;
 requireProof(cp?.phase==='PROTECTED'&&!cp.halted&&!cp.inFlight&&e?.symbol===s.symbol&&
  name.test(e.clientPrefix)&&name.test(prefix(e))&&isSameEntryRef(e,e.orderId)&&positive(e.qty)&&
  positive(e.entryPrice)&&['LONG','SHORT'].includes(e.side)&&isSameEntryRef(e,managed?.entry?.orderId)&&
  managed.entry.clientPrefix===e.clientPrefix&&sameId(cp.stop?.id,managed.stop?.id)&&
  intent?.phase==='PROTECTED'&&intent.clientId===e.clientPrefix&&isSameEntryRef(e,intent.orderId),
  'vị thế hoặc checkpoint OCC chưa khớp');
 const legs=new Map(),roles=new Set();
 const recordedManual=cp.stepStop?.manualFills||{};
 for(const [role,proof] of Object.entries(recordedManual))
  requireProof(proof?.leg?.role===role&&id(proof.orderId)&&name.test(proof.clientId),'bằng chứng chốt tay không hợp lệ');
 requireProof(Array.isArray(cp.tps)&&cp.stop?.role==='SL','thiếu SL/TP đã lưu');
 for(const leg of [cp.stop,...cp.tps,...Object.values(recordedManual).map(x=>x.leg)]){
  const step=leg?.step??0;
  requireProof(leg&&['SL','TP1','TP2','TP3'].includes(leg.role)&&!roles.has(leg.role)&&
   id(leg.id)&&!legs.has(String(leg.id))&&positive(leg.triggerPrice)&&
   (leg.role==='SL'?[0,1,2].includes(step)&&(!step||(leg.reduceOnly===true&&positive(leg.qty))):positive(leg.qty))&&
   recordedProtectionLeg(e,leg),'định danh SL/TP không khớp');
  roles.add(leg.role);legs.set(String(leg.id),leg);
 }
 return {cp,e,legs,manual:recordedManual};
}
function matches(row,leg,owned,{candidate=false}={}){
 if(!row||!leg||(!candidate||leg.id!=null)&&!sameId(row.algoId,leg.id))return false;
 if(!id(row.algoId)||row.symbol!==owned.e.symbol||row.clientAlgoId!==leg.clientId||
    row.positionSide!=='BOTH'||row.side!==closeSide(owned.e)||
    row.workingType!=='CONTRACT_PRICE'||!equal(row.triggerPrice,leg.triggerPrice))return false;
 if(leg.role==='SL'&&!leg.step)return row.orderType==='STOP_MARKET'&&yes(row.closePosition);
 return row.orderType===(leg.role==='SL'?'STOP_MARKET':'TAKE_PROFIT_MARKET')&&
  yes(row.reduceOnly)&&no(row.closePosition)&&equal(row.quantity,leg.qty);
}
function inspectOpen(rows,owned,candidate=null){
 requireProof(Array.isArray(rows),'không đọc được danh sách Algo');
 const byRole=new Map();
 for(const row of rows){
  const pending=candidate&&row?.clientAlgoId===candidate.clientId;
  const leg=pending?candidate:owned.legs.get(String(row?.algoId));
  const key=pending?'candidate':leg?.role;
  requireProof(matches(row,leg,owned,{candidate:!!pending})&&active.has(row.algoStatus)&&
   !byRole.has(key)&&!(leg?.role!=='SL'&&owned.manual[leg?.role]),'Algo lạ hoặc sai trạng thái');
  byRole.set(key,row);
 }
 return byRole;
}
async function freshView(s,owned,candidate){
 const [snapshot,rawRows,q]=await Promise.all([s.inspect(),s.api.get('/fapi/v1/openAlgoOrders',{symbol:s.symbol}),
  s.api.get('/fapi/v1/ticker/price',{symbol:s.symbol})]);
 const account=await custodyAccount(s,owned.e,snapshot),rows=onlyWatchedEntriesRemoved(s,owned.e,rawRows);
 requireProof(account?.symbol===s.symbol&&account.dualSidePosition===false&&account.positionSourcesAgree===true&&
  account.openOrders===0&&account.openAlgos===rows?.length&&q?.symbol===s.symbol&&positive(q.price),'vị thế, lệnh hoặc giá Binance chưa đồng bộ');
 const raw=account.positionBTC;
 requireProof(Number.isFinite(raw)&&raw===account.accountPositionBTC&&
  (!raw||(Math.sign(raw)===(owned.e.side==='LONG'?1:-1)&&
   equal(account.entryPrice,owned.e.entryPrice)&&Math.abs(raw)<=Number(owned.e.qty))),'vị thế Binance khác entry OCC');
 return {qty:Math.abs(raw),price:Number(q.price),open:inspectOpen(rows,owned,candidate)};
}
async function verifiedEntry(s,e){
 if(e.adoption){const cp=new ProtectionCheckpoint(s.protectionPath).load();await verifyAdoptedExposure(s,cp,await s.inspect());return;}
 const o=await s.api.get('/fapi/v1/order',{symbol:s.symbol,orderId:e.orderId});
 requireProof(o?.symbol===s.symbol&&sameId(o.orderId,e.orderId)&&o.clientOrderId===e.clientPrefix&&
  o.side===(e.side==='LONG'?'BUY':'SELL')&&o.positionSide==='BOTH'&&o.status==='FILLED'&&
  ['LIMIT','MARKET'].includes(o.type)&&no(o.reduceOnly)&&!yes(o.closePosition)&&
  equal(o.origQty,e.qty)&&equal(o.executedQty,e.qty)&&equal(o.avgPrice,e.entryPrice),'lệnh mở OCC chưa được Binance xác nhận');
}
async function verifiedFill(s,owned,leg){
 const manual=owned.manual[leg.role];
 const algo=await s.api.get('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:leg.id});
 requireProof(matches(algo,leg,owned),'lịch sử Algo không khớp '+leg.role);
 if(manual?algo.algoStatus!=='CANCELED'||(algo.actualOrderId&&String(algo.actualOrderId)!=='0'):
    !['FINISHED','TRIGGERED'].includes(algo.algoStatus)||!id(algo.actualOrderId))return null;
 const orderId=manual?manual.orderId:algo.actualOrderId;
 requireProof(!sameId(orderId,owned.e.orderId),'lệnh TP trùng với lệnh mở');
 const order=await s.api.get('/fapi/v1/order',{symbol:s.symbol,orderId});
 requireProof(order?.symbol===s.symbol&&sameId(order.orderId,orderId)&&order.positionSide==='BOTH'&&
  order.side===closeSide(owned.e)&&order.type==='MARKET'&&yes(order.reduceOnly)&&
  !yes(order.closePosition)&&equal(order.origQty,leg.qty)&&(!manual||order.clientOrderId===manual.clientId),
  'lệnh khớp không thuộc '+leg.role);
 if(order.status!=='FILLED'||!equal(order.executedQty,leg.qty)||!positive(order.avgPrice))return null;
 return String(orderId);
}
// A missing TP can also mean a manual cancellation. A restarted monitor
// may account for that reduction only after verifying its actual child fill.
export async function verifyOfflineTakeProfits(s,openIds){
 const owned=loadOwned(s),used=new Set();
 const tps=[...owned.legs.values()].filter(leg=>leg.role!=='SL');
 const recordedQty=tps.reduce((sum,leg)=>sum+Number(leg.qty),0);
 const tolerance=s.filters.stepSize*1e-6;
 // Older bot-requested manual exits durably removed the corresponding TP
 // from the checkpoint. Such records no longer contain all three TP sizes.
 if(recordedQty>Number(owned.e.qty)+tolerance||
    (tps.length===3&&Math.abs(recordedQty-Number(owned.e.qty))>tolerance))
  throw Error(s.symbol+' · Khối lượng TP đã lưu khác lệnh vào OCC');
 for(const leg of tps){
  if(openIds.has(String(leg.id)))continue;
  const child=await verifiedFill(s,owned,leg);
  if(!child||used.has(child))throw Error(s.symbol+' · Chưa xác minh được lệnh '+leg.role+' đã khớp đủ trên Binance');
  used.add(child);
 }
}
async function milestone(s,owned,view,bufferPct=s.config.stepStopBufferPct??0){
 const carried=owned.e.adoption?.settledTargets||[];
 const fills=new Set(carried),used=new Set(),byRole=new Map();
 let filledQty=0;
 for(const leg of owned.legs.values()){
  if(leg.role==='SL')continue;
  byRole.set(leg.role,leg);
  if(view.open.has(leg.role))continue;
  const order=await verifiedFill(s,owned,leg);
  if(!order)return null;
  requireProof(!used.has(order),'ID lệnh khớp TP bị trùng');
  fills.add(leg.role);used.add(order);filledQty+=Number(leg.qty);
 }
 // Legacy manual partial exits with no signed evidence do not authorize a move.
 if(!fills.has('TP1')||!['TP1','TP2','TP3'].every(x=>byRole.has(x)||carried.includes(x)))return null;
 const step=s.filters?.stepSize;
 requireProof(positive(step),'thiếu bước khối lượng');
 if(Math.abs(Number(owned.e.qty)-filledQty-view.qty)>Number(step)*1e-6)return null;
 const stage=fills.has('TP2')?2:1;
 const originalTP1=byRole.get('TP1')?.triggerPrice??(carried.includes('TP1')?liveTargets(owned.e.entryPrice,owned.e.side,owned.e.adoption.settings).tp1:null);
 const target=bufferedEntryStop(stage===1?owned.e.entryPrice:originalTP1,owned.e.side,bufferPct);
 const tick=s.filters?.tickSize;
 requireProof(positive(tick),'thiếu bước giá');
 const triggerPrice=roundTick(target,tick,owned.e.side==='LONG'?'down':'up');
 return {stage,triggerPrice};
}
const improves=(side,from,to)=>side==='LONG'?to>from:to<from;
function validatePending(s,p,owned){
 const {e,cp}=owned,c=p.candidate;
 requireProof(p.entryClientId===e.clientPrefix&&isSameEntryRef(e,p.entryOrderId)&&
  p.side===e.side&&sameId(p.oldStop?.id,cp.stop.id)&&p.oldStop.clientId===cp.stop.clientId&&
  c?.role==='SL'&&[1,2].includes(c.step)&&c.step>(cp.stop.step||0)&&c.type==='STOP_MARKET'&&
  c.clientId===stepClientId(e,c.step)&&positive(c.qty)&&Number(c.qty)<=Number(e.qty)&&
  c.reduceOnly===true&&positive(c.triggerPrice)&&improves(e.side,Number(cp.stop.triggerPrice),Number(c.triggerPrice))&&
  (!c.id||id(c.id)),'checkpoint chuyển SL khác entry hoặc SL hiện tại');
}
function clearOrCommit(s,p,owned,newStop){
 if(newStop)saveProtection(s,{...owned.cp,stop:newStop});
 finishPending(s);
 if(newStop)s.log('STEP_STOP_MOVED','Đã xác minh SL '+s.symbol+' chuyển đến '+newStop.triggerPrice+' sau TP'+newStop.step);
 return true;
}
async function exactStop(s,owned,leg){
 const params=leg.id?{symbol:s.symbol,algoId:leg.id}:{symbol:s.symbol,clientAlgoId:leg.clientId};
 const row=await s.api.get('/fapi/v1/algoOrder',params);
 requireProof(matches(row,leg,owned,{candidate:!leg.id}),'Binance trả sai SL đang đối soát');
 return row;
}
function canRetryCancel(s,p,target,mode){
 if(!expiredWindow(s,p.cancelAt))return false;
 if(mode===true)return true;
 const retried=p.autoRetriedCancelIds;
 return mode==='auto'&&(retried===undefined||
  Array.isArray(retried)&&retried.every(id)&&!retried.includes(String(target)));
}
function recordCancel(s,p,phase,target,mode){
 if(p.phase===phase&&mode==='auto'){
  requireProof(canRetryCancel(s,p,target,mode),'đã hết lượt tự thử hủy SL');
  p.autoRetriedCancelIds=[...(p.autoRetriedCancelIds||[]),String(target)];
 }
 p.phase=phase;p.cancelAt=s.api.exchangeNow();savePending(s,p);
}
async function rollback(s,p,owned,view,retryConfirmedCancel){
 const c=p.candidate;
 requireProof(view.open.has('SL')&&(!view.qty||!p.oldStop.step||Number(p.oldStop.qty)>=view.qty),
  'SL cũ không phủ đủ vị thế, giữ SL mới');
 if(view.open.has('candidate')){
  if(p.phase==='ROLLBACK'&&!canRetryCancel(s,p,c.id,retryConfirmedCancel))
   throw Error('Chờ Binance xác nhận hủy chính xác SL phụ '+c.id);
  if(view.qty){
   await verifiedEntry(s,owned.e);
   const proof=await milestone(s,owned,view),fresh=await freshView(s,owned,c);
   requireProof(proof?.stage>=c.step&&equal(fresh.qty,view.qty)&&
    fresh.open.has('SL')&&sameId(fresh.open.get('candidate')?.algoId,c.id)&&
    improves(owned.e.side,Number(p.oldStop.triggerPrice),fresh.price),
    'vị thế, TP hoặc giá chưa an toàn để hủy SL phụ');
  }
  recordCancel(s,p,'ROLLBACK',c.id,retryConfirmedCancel);
  await s.api.del('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:c.id});
 }
 const end=await exactStop(s,owned,c),after=await freshView(s,owned,c);
 requireProof(terminal.has(end.algoStatus)&&!after.open.has('candidate')&&
  (!after.qty||after.open.has('SL')&&(!p.oldStop.step||p.oldStop.qty>=after.qty)),
  'chưa xác nhận hủy SL phụ và bảo vệ SL cũ');
 if(after.qty)saveProtection(s,{...owned.cp,stepStop:{...owned.cp.stepStop,blockedStage:c.step,
  reason:'Đã giữ SL cũ khi giá thay đổi trong lúc dời SL'}});
 return clearOrCommit(s,p,owned,null);
}
// A lost POST may never have reached Binance. Wait beyond its receive window
// and require two independent signed absences. Known remaining exit orders on
// a FLAT position stay owned by the normal cleanup. For an open position the
// original STOP and the entire quantity change must both still be proved.
async function confirmUnsent(s,p,owned){
 if(p.phase!=='SUBMITTING'||p.candidate.id||!expiredWindow(s,p.sentAt))return false;
 let quantity;
 for(let i=0;i<2;i++){
  const view=await freshView(s,owned,p.candidate);
  if(view.open.has('candidate')||(i&&quantity!==view.qty))return false;
  quantity=view.qty;
  if(quantity){
   if(!view.open.has('SL')||(owned.cp.stop.step&&owned.cp.stop.qty<quantity))return false;
   await verifiedEntry(s,owned.e);
   const proof=await milestone(s,owned,view);
   if(!proof||proof.stage<p.candidate.step)return false;
  }
  try{await exactStop(s,owned,p.candidate);return false;}
  catch(e){if(!missingOrder(e))throw e;}
 }
 if(quantity)saveProtection(s,{...owned.cp,stepStop:{...owned.cp.stepStop,blockedStage:p.candidate.step,
  reason:'Binance không ghi nhận SL mới; đã xác minh SL cũ còn phủ đủ vị thế'}});
 finishPending(s);
 s.log('STEP_STOP_CLEARED',quantity?'Đã xác minh SL cũ, Binance không ghi nhận lệnh dời SL':
  'Binance xác nhận '+s.symbol+' FLAT; SL chưa được gửi thành công, đối soát các lệnh OCC còn lại');
 return true;
}
async function settle(s,p,owned,retryConfirmedCancel){
 const c=p.candidate;
 validatePending(s,p,owned);
 const view=await freshView(s,owned,c);
 if(p.phase==='REJECTED'){
  requireProof(!view.open.has('candidate')&&(!view.qty||view.open.has('SL')),'SL cũ chưa xác minh sau khi sàn từ chối');
  saveProtection(s,{...owned.cp,stepStop:{...owned.cp.stepStop,blockedStage:c.step,reason:p.reason}});
  finishPending(s);s.log('STEP_STOP_REJECTED',p.reason);return true;
 }
 let row;
 try{row=await exactStop(s,owned,c);}
 catch(e){
  if(missingOrder(e)&&await confirmUnsent(s,p,owned))return true;
  throw e;
 }
 requireProof(!sameId(row.algoId,p.oldStop.id),'sàn trả trùng ID cho hai SL');
 c.id=String(row.algoId);
 if(!view.qty){
  const again=await freshView(s,owned,c);
  requireProof(!again.qty,'vị thế vừa thay đổi trong lúc đối soát');
  if(!again.open.has('candidate')&&terminal.has(row.algoStatus))return clearOrCommit(s,p,owned,null);
  if(!again.open.has('SL')){
   const old=await exactStop(s,owned,p.oldStop);
   requireProof(terminal.has(old.algoStatus)&&again.open.has('candidate')&&active.has(row.algoStatus),'hai SL chưa ổn định sau khi đóng vị thế');
   // Keep ownership if the primary checkpoint commits before the sidecar clears.
   p.phase='CANCELLING';savePending(s,p);
   return clearOrCommit(s,p,owned,c);
  }
  requireProof(again.open.has('candidate')&&active.has(row.algoStatus),'SL chờ xử lý sau khi vị thế đã đóng');
  return await rollback(s,p,owned,again,retryConfirmedCancel);
 }
 if(p.phase==='ROLLBACK')return await rollback(s,p,owned,view,retryConfirmedCancel);
 if(terminal.has(row.algoStatus)&&!view.open.has('candidate')&&view.open.has('SL')){
  requireProof(!p.oldStop.step||p.oldStop.qty>=view.qty,'SL cũ không đủ khối lượng');
  saveProtection(s,{...owned.cp,stepStop:{...owned.cp.stepStop,blockedStage:c.step,
   reason:'SL mới đã kết thúc trên Binance; giữ SL cũ'}});
  return clearOrCommit(s,p,owned,null);
 }
 requireProof(active.has(row.algoStatus)&&view.open.has('candidate')&&sameId(view.open.get('candidate').algoId,c.id),
  'SL mới chưa được xác minh đang hoạt động');
 if(p.phase!=='CANCELLING'||view.open.has('SL')&&canRetryCancel(s,p,p.oldStop.id,retryConfirmedCancel)){
  requireProof(view.open.has('SL')&&view.qty<=c.qty,'SL cũ hoặc khối lượng vừa thay đổi');
  const proof=await milestone(s,owned,view,p.bufferPct??0);
  const target=c.step===1?roundTick(bufferedEntryStop(owned.e.entryPrice,owned.e.side,p.bufferPct??0),s.filters.tickSize,owned.e.side==='LONG'?'down':'up'):
   proof?.triggerPrice;
  requireProof(proof?.stage>=c.step&&equal(target,c.triggerPrice),'bằng chứng chốt TP đã thay đổi');
  await verifiedEntry(s,owned.e);
  const last=await freshView(s,owned,c);
  requireProof(equal(last.qty,view.qty)&&last.open.has('SL')&&last.open.has('candidate')&&
   sameId(last.open.get('candidate').algoId,c.id),'vị thế hoặc hai SL vừa thay đổi; giữ SL cũ');
  if(!improves(owned.e.side,c.triggerPrice,last.price)){
   // A previous old-stop cancellation could still settle. Removing its
   // replacement as well would leave an open position without any STOP.
   requireProof(p.phase!=='CANCELLING','giá đã qua SL mới; chờ xác nhận SL cũ, giữ cả hai lệnh');
   return await rollback(s,p,owned,last,retryConfirmedCancel);
  }
  recordCancel(s,p,'CANCELLING',p.oldStop.id,retryConfirmedCancel);
  // An in-session recovery may retry once per exact target after expiry;
  // subsequent attempts require an explicit operator reconciliation.
  await s.api.del('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:p.oldStop.id});
 }
 const end=await exactStop(s,owned,p.oldStop),after=await freshView(s,owned,c);
 requireProof(terminal.has(end.algoStatus)&&!after.open.has('SL')&&
  after.open.has('candidate')&&sameId(after.open.get('candidate').algoId,c.id)&&after.qty<=c.qty,
  'chưa xác minh SL cũ kết thúc và SL mới còn hiệu lực');
 return clearOrCommit(s,p,owned,c);
}

export async function advanceStepStop(s,{recoverOnly=false,retryConfirmedCancel=false,openAlgos=null}={}){
 const pending=readStepStopIntent(s);
 if(!pending&&(recoverOnly||!s.config?.stepStopEnabled))return false;
 requireProof(s.environment==='production'&&s.api&&s.stepStopPath&&!s.pendingLimit,'chưa có phiên Binance phù hợp');
 const owned=loadOwned(s),{cp,e}=owned;
 if(pending){
  // Commit is two local writes. An abrupt restart after the first must not
  // issue a second DELETE or mistake the next trade for this one.
  if(pending.entryClientId===e.clientPrefix&&sameId(pending.entryOrderId,e.orderId)&&
     sameId(cp.stop.id,pending.candidate?.id)&&cp.stop.clientId===pending.candidate.clientId&&
     cp.stop.step===pending.candidate.step&&equal(cp.stop.qty,pending.candidate.qty)&&
     equal(cp.stop.triggerPrice,pending.candidate.triggerPrice)&&pending.phase==='CANCELLING'){
   finishPending(s);return true;
  }
  return await settle(s,pending,owned,recoverOnly&&retryConfirmedCancel);
 }
 if(cp.stop.step===2||cp.stepStop?.blockedStage===2)return false;
 const rows=openAlgos??await s.api.get('/fapi/v1/openAlgoOrders',{symbol:s.symbol});
 const open=inspectOpen(rows,owned);
 if((cp.stop.step||cp.stepStop?.blockedStage)?open.has('TP2'):open.has('TP1'))return false;
 const view=await freshView(s,owned);
 if(!view.qty)return false;
 requireProof(view.open.has('SL'),'SL hiện tại không còn hoạt động');
 const proof=await milestone(s,owned,view);
 if(!proof||proof.stage<=(cp.stop.step||0)||proof.stage<=(cp.stepStop?.blockedStage||0)||
    !improves(e.side,Number(cp.stop.triggerPrice),proof.triggerPrice)||
    !improves(e.side,proof.triggerPrice,view.price))return false;
 await verifiedEntry(s,e);
 const p={version:1,symbol:s.symbol,phase:'SUBMITTING',entryClientId:e.clientPrefix,entryOrderId:e.orderId,
  side:e.side,bufferPct:s.config.stepStopBufferPct??0,oldStop:{...cp.stop},candidate:{role:'SL',id:null,clientId:stepClientId(e,proof.stage),
   type:'STOP_MARKET',triggerPrice:proof.triggerPrice,qty:view.qty,reduceOnly:true,step:proof.stage}};
 const final=await freshView(s,owned);
 requireProof(equal(final.qty,view.qty)&&final.open.has('SL')&&improves(e.side,proof.triggerPrice,final.price)&&
  [...view.open.keys()].sort().join() === [...final.open.keys()].sort().join(),'SL, giá hoặc vị thế vừa thay đổi');
 p.sentAt=s.api.exchangeNow();savePending(s,p);
 const c=p.candidate;
 let ack;
 try{
  ack=await s.api.post('/fapi/v1/algoOrder',{symbol:s.symbol,side:closeSide(e),positionSide:'BOTH',
   algoType:'CONDITIONAL',type:'STOP_MARKET',workingType:'CONTRACT_PRICE',reduceOnly:'true',
   quantity:String(c.qty),triggerPrice:String(c.triggerPrice),clientAlgoId:c.clientId});
 }catch(err){
  if(!rejectedSubmission(err))throw err;
  p.phase='REJECTED';p.reason='Binance từ chối dời SL '+s.symbol+' sau TP'+c.step+'. '+err.message;
  savePending(s,p);return await settle(s,p,owned);
 }
 requireProof(ack?.clientAlgoId===c.clientId&&id(ack.algoId)&&!sameId(ack.algoId,cp.stop.id),'ACK của SL mới chưa đúng');
 c.id=String(ack.algoId);p.phase='CONFIRMED';savePending(s,p);
 return await settle(s,p,owned);
}
