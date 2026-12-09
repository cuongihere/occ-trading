// Optional BTCUSDT LIMIT pullback executor. MARKET remains the default.
// A LIMIT that fills while the app is offline is NOT exchange-side protected
// until OCC receives the fill and installs a verified STOP; document this risk.
import {randomBytes,createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {draftProtectedOrder} from './futures-order-plan.mjs';
import {roundTick} from './futures-sizing.mjs';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';
import {ProtectionCoordinator} from './futures-protection-orchestrator.mjs';
import {isEntryPrefix} from './futures-closed-checkpoint.mjs';

const completed=new Set(['FILLED','CANCELED','EXPIRED','EXPIRED_IN_MATCH']);
const live=new Set(['NEW','PARTIALLY_FILLED']);
const near=(a,b)=>Number.isFinite(Number(a))&&Number.isFinite(Number(b))&&
 Math.abs(Number(a)-Number(b))<1e-8;
const closeSide=side=>side==='LONG'?'SELL':'BUY';
function checkOrder(o,p){
 if(!o||o.symbol!==(p.symbol||'BTCUSDT')||!/^\d+$/.test(String(o.orderId||''))||
  (p.orderId!=null&&String(o.orderId)!==String(p.orderId))||
  o.clientOrderId!==p.clientId||o.positionSide!=='BOTH'||
  o.type!=='LIMIT'||o.timeInForce!=='GTD'||o.side!==(p.side==='LONG'?'BUY':'SELL')||
  !near(o.price,p.price)||!near(o.origQty,p.qty)||
  !Number.isFinite(Number(o.executedQty))||Number(o.executedQty)<0||
  Number(o.executedQty)>p.qty+1e-8)
  throw Error('Binance LIMIT không đúng orderId/clientId/giá/khối lượng OCC');
 return o;
}
export async function readVerifiedLimit(s,p){
 if(p.orderId==null&&p.phase!=='LIMIT_SENDING')
  throw Error('Thiếu Order ID LIMIT đã ghi; không thay thế danh tính lệnh');
 const o=checkOrder(await s.api.get('/fapi/v1/order',p.orderId==null?
  {symbol:s.symbol,origClientOrderId:p.clientId}:{symbol:s.symbol,orderId:p.orderId}),p);
 if(p.orderId==null){
  // Recover a lost entry ACK by signed identity read only, never another POST.
  p.orderId=String(o.orderId);p.phase='LIMIT_PENDING';
  s.saveIntent({...p,phase:'LIMIT_PENDING'});
  s.log('LIMIT_ACK_RECOVERED','Binance xác nhận lại Order ID LIMIT '+s.symbol,
   {orderId:p.orderId,clientId:p.clientId,status:o.status});
 }
 return o;
}
// The transport gives mutations a 5s recvWindow. A missing acknowledgement
// can be followed by a second DELETE only for the same still-working order.
async function verifyCancelRetry(s,p,order){
 const intent=JSON.parse(readFileSync(s.intentPath,'utf8'));
 const validTime=n=>Number.isSafeInteger(n)&&n>0;
 if(!s.busy||s.environment!=='production'||s.pendingLimit!==p||intent?.phase!=='LIMIT_CANCEL_SENDING'||
    (intent.symbol||'BTCUSDT')!==s.symbol||!isEntryPrefix(s.symbol,intent.clientId)||
    !['LONG','SHORT'].includes(intent.side)||!(Number(intent.price)>0&&Number(intent.qty)>0)||
    String(intent.orderId)!==String(p.orderId)||intent.clientId!==p.clientId||
    intent.side!==p.side||Number(intent.price)!==Number(p.price)||Number(intent.qty)!==Number(p.qty)||
    (intent.accountKeyFingerprint!=null&&(typeof s.api.key!=='string'||
     intent.accountKeyFingerprint!==createHash('sha256').update(s.api.key).digest('hex'))))
  throw Error('Checkpoint hủy LIMIT không khớp mã, tài khoản hoặc định danh lệnh OCC');
 const now=(await s.api.get('/fapi/v1/time')).serverTime;
 if(!validTime(now))throw Error('Chưa xác minh được thời gian Binance để đối soát lần hủy LIMIT trước');
 if(intent.cancelObservedAt==null){
  // Older checkpoints and processes interrupted mid-DELETE have no reliable
  // upper bound on its signed timestamp. Start a full window on Binance time.
  s.saveIntent({...intent,cancelObservedAt:now});
  throw Error('Đã ghi mốc Binance; đợi yêu cầu hủy LIMIT trước hết hạn');
 }
 if(!validTime(intent.cancelObservedAt)||(intent.cancelAttemptAt!=null&&!validTime(intent.cancelAttemptAt))||
    now-Math.max(intent.cancelObservedAt,intent.cancelAttemptAt||0)<=15000)
  throw Error('Đợi Binance xác nhận yêu cầu hủy LIMIT trước');
 const open=await s.api.get('/fapi/v1/openOrders',{symbol:s.symbol});
 const rows=Array.isArray(open)?open.filter(o=>String(o?.orderId)===String(p.orderId)||o?.clientOrderId===p.clientId):[];
 if(rows.length!==1)throw Error('Binance chưa xác nhận đúng một LIMIT OCC đang mở');
 for(const row of [order,rows[0]]){
  checkOrder(row,p);
  if(!live.has(row.status)||row.status!==order.status||Number(row.executedQty)!==Number(order.executedQty)||
     Number(row.price)!==Number(p.price)||Number(row.origQty)!==Number(p.qty)||
     ![false,'false'].includes(row.reduceOnly)||![false,'false'].includes(row.closePosition)||
     (intent.goodTillDate!=null&&Number(row.goodTillDate)!==Number(intent.goodTillDate)))
   throw Error('Chi tiết LIMIT đang mở đã thay đổi; chờ Binance xác nhận lại');
 }
}
// A terminal entry's executedQty is historical, not its remaining position.
// The operator may have closed it on Binance while OCC was halted/offline.
// Only explicit reconciliation may clear that stale pending record; ordinary
// polling must retain it when the fill is merely ahead of position snapshots.
async function reconcileAlreadyClosedLimit(s,p,original){
 const api=s.api,symbol=s.symbol,qty=Number(original.executedQty);
 const assertCheckpoint=()=>{
  const intent=existsSync(s.intentPath)?JSON.parse(readFileSync(s.intentPath,'utf8')):null;
  const protection=existsSync(s.protectionPath)?new ProtectionCheckpoint(s.protectionPath).load():null;
  if(s.armed||!s.busy||s.connecting||s.api!==api||s.pendingLimit!==p||s.activeProtection)
   throw Error('Trạng thái '+symbol+' đã thay đổi; tắt AUTO rồi đối soát lại');
  if(!['LIMIT_SENDING','LIMIT_PENDING','LIMIT_CANCEL_SENDING'].includes(intent?.phase)||
     intent.clientId!==p.clientId||String(intent.orderId)!==String(p.orderId))
   throw Error('Checkpoint LIMIT '+symbol+' chưa rõ kết quả; giữ khóa để đối soát');
  if(protection?.inFlight||['SL_SENDING','TP_SENDING'].includes(protection?.phase))
   throw Error('SL/TP '+symbol+' đã gửi nhưng chưa rõ kết quả; không xóa checkpoint');
 };
 const requireZero=row=>{
  const value=row?.positionAmt;
  if(row?.symbol!==symbol||row.positionSide!=='BOTH'||
     !['string','number'].includes(typeof value)||String(value).trim()===''||
     !Number.isFinite(Number(value))||Number(value)!==0)
   throw Error('Chưa xác minh vị thế '+symbol+' đã về 0 từ Binance; giữ LIMIT cũ');
 };
 assertCheckpoint();
 // Two sequential, independent signed snapshots. Even an explicit zero V3
 // row must agree with account.positions; neither missing data nor a stale
 // overview may authorize discarding an accepted order's durable identity.
 for(let i=0;i<2;i++){
  const order=await readVerifiedLimit(s,p);
  if(!completed.has(order.status)||order.status!==original.status||
     !near(order.executedQty,qty)||!(qty>0)||
     (order.status==='FILLED'&&!near(qty,p.qty)))
   throw Error('Trạng thái/khối lượng LIMIT '+symbol+' thay đổi khi đối soát');
  const [risk,account,mode,orders,algos]=await Promise.all([
   api.get('/fapi/v3/positionRisk',{symbol}),api.get('/fapi/v2/account'),
   api.get('/fapi/v1/positionSide/dual'),api.get('/fapi/v1/openOrders',{symbol}),
   api.get('/fapi/v1/openAlgoOrders',{symbol})
  ]);
  if(mode?.dualSidePosition!==false||!Array.isArray(risk)||risk.length>1)
   throw Error('Không xác minh được vị thế One-way '+symbol+' trên Binance');
  if(risk.length)requireZero(risk[0]);
  const matching=Array.isArray(account?.positions)?account.positions.filter(row=>row?.symbol===symbol):[];
  if(matching.length!==1)
   throw Error('Tài khoản Binance thiếu vị thế '+symbol+' để xác minh đã về 0');
  requireZero(matching[0]);
  if(!Array.isArray(orders)||orders.length)
   throw Error(symbol+' còn lệnh thường hoặc chưa đọc được danh sách; kiểm tra Binance rồi Đối soát lại');
  if(!Array.isArray(algos)||algos.length)
   throw Error(symbol+' còn SL/TP/lệnh điều kiện hoặc chưa đọc được danh sách; kiểm tra lệnh còn treo trên Binance rồi Đối soát lại');
  assertCheckpoint();
 }
 s.saveIntent({phase:'CLEARED',symbol,orderId:p.orderId,clientId:p.clientId,
  filledQty:qty,reason:'LIMIT_ALREADY_CLOSED',at:Date.now()});
 s.pendingLimit=null;s.restoredPendingLimit=false;s.limitCancelUncertain=false;
 // Record the verified entry only. The external exit price, cause and P&L
 // must come from real exchange fills, never from this FLAT observation.
 try{s.registerRealOrder({orderId:p.orderId,groupId:p.clientId,
  clientId:p.clientId,role:'ENTRY',side:p.side==='LONG'?'BUY':'SELL'});}
 catch(e){s.log('HISTORY_FAILED','Đã đối soát LIMIT; chưa ghi lịch sử Entry: '+e.message);}
 s.log('LIMIT_ALREADY_CLOSED','Binance xác nhận LIMIT '+symbol+' đã khớp nhưng vị thế đã đóng, không còn lệnh chờ; AUTO vẫn OFF',
  {orderId:p.orderId,clientId:p.clientId,status:original.status,executedQty:qty});
}
export function installLimitEntry(BrowserFutures){
 BrowserFutures.prototype.submitLimit=async function(signal,account,marketPrice,dispatchGuard=null){
  this.limitSubmissionStarted=false;
  const c=this.config,side=signal.side;
  if(this.pendingLimit||this.activeProtection||this.halted||!this.armed)
   throw Error('Có vị thế hoặc LIMIT chưa đối soát');
  if(!['LONG','SHORT'].includes(side))throw Error('Sai chiều LIMIT');
  const basis=Number(c.limitBasis==='M15_CLOSE'?signal.candleClose:
   c.limitBasis==='OCC_TRIGGER'?signal.triggerPrice:signal.crossPrice);
  if(!(basis>0)||!(marketPrice>0))throw Error('Thiếu giá giao cắt OCC/nến M15 xác minh');
  const exactTrigger=c.limitBasis==='OCC_TRIGGER';
  const reference=side==='LONG'?Math.min(basis,marketPrice):Math.max(basis,marketPrice);
  const data=await this.api.get('/fapi/v1/exchangeInfo');
  const symbol=data?.symbols?.find(x=>x.symbol===this.symbol&&x.status==='TRADING'&&['PERPETUAL','TRADIFI_PERPETUAL'].includes(x.contractType));
  const lot=symbol?.filters?.find(x=>x.filterType==='LOT_SIZE');
  const tick=Number(symbol?.filters?.find(x=>x.filterType==='PRICE_FILTER')?.tickSize);
  const minNotional=Number(symbol?.filters?.find(x=>x.filterType==='MIN_NOTIONAL')?.notional)||5;
  if(!(Number(lot?.stepSize)>0&&Number(lot?.minQty)>0&&tick>0))
   throw Error('Không xác minh được LOT_SIZE/PRICE_FILTER Binance');
  // Exact OCC trigger is the BTC price threshold, not the crossing SMMA value.
  const desired=exactTrigger?basis:
   reference*(1+(side==='LONG'?-1:1)*c.limitOffsetPct/100);
  const price=roundTick(desired,tick,side==='LONG'?'down':'up');
  if(!(price>0)||(side==='LONG'&&price>=marketPrice)||
     (side==='SHORT'&&price<=marketPrice))
   throw Error(exactTrigger?'Giá kích hoạt OCC không còn là LIMIT chờ tốt hơn LAST; bỏ qua tín hiệu':
    'LIMIT không còn giá tốt hơn LAST');
  const plan=draftProtectedOrder({side,account,
   filters:{stepSize:Number(lot.stepSize),minQty:Number(lot.minQty),
    minNotional,tickSize:tick},quotePrice:price},c);
  const clientId=(this.symbol==='BTCUSDT'?'OCCBTC-':'OCCM-')+randomBytes(7).toString('hex');
  const now=Date.now();
  // GTD is interpreted by Binance, so use the same adjusted clock as signing.
  // Local waiting/expiry timestamps remain paired with Date.now() below.
  const exchangeNow=typeof this.api.exchangeNow==='function'?this.api.exchangeNow():now;
  const goodTillDate=Math.floor((exchangeNow+660000)/1000)*1000;
  if(!Number.isSafeInteger(exchangeNow)||exchangeNow<=0||!Number.isSafeInteger(goodTillDate))
   throw Error('Giờ Binance không hợp lệ; chưa gửi LIMIT');
  const p={symbol:this.symbol,phase:'LIMIT_SENDING',clientId,side,qty:plan.qtyBTC,price,protectionSettings:this.config,signalId:signal.id,
    signalBarTime:Number(signal.barTime),signalClose:Number(signal.candleClose),
    signalTriggerPrice:Number(signal.triggerPrice),signalCrossMA:Number(signal.crossPrice),
   orderId:null,startedAt:now,expiresAt:now+c.limitWaitSeconds*1000,goodTillDate,
   stepSize:Number(lot.stepSize),tickSize:tick};
  if(typeof this.api.key==='string'&&this.api.key.length>=8)
   p.accountKeyFingerprint=createHash('sha256').update(this.api.key).digest('hex');
  // From this durable checkpoint onwards a Binance order may have been sent.
  if(typeof dispatchGuard==='function')dispatchGuard();
  this.limitSubmissionStarted=true;
  this.saveIntent({...p,phase:'LIMIT_SENDING'});
  this.pendingLimit=p;
  this.log('LIMIT_SENDING','Gửi LIMIT '+side+' @'+price,{side,orderType:'LIMIT',quantity:plan.qtyBTC,price,clientId,expiresAt:p.expiresAt});
  // Never retry a mutation if ACK is lost.
  const ack=await this.api.post('/fapi/v1/order',{
   symbol:this.symbol,side:side==='LONG'?'BUY':'SELL',positionSide:'BOTH',
   type:'LIMIT',timeInForce:'GTD',quantity:String(plan.qtyBTC),price:String(price),
   goodTillDate,newClientOrderId:clientId,newOrderRespType:'ACK'
  });
  if(!ack?.orderId)throw Error('Binance chưa xác nhận LIMIT Order ID');
  p.orderId=String(ack.orderId);p.phase='LIMIT_PENDING';
  this.pendingLimit=p;
  this.log('LIMIT_ACK','Binance trả Order ID LIMIT',{orderId:p.orderId,clientId,orderType:'LIMIT',price,quantity:plan.qtyBTC});
  this.saveIntent({...p,phase:'LIMIT_PENDING'});
  const o=await readVerifiedLimit(this,p);
  if(!live.has(o.status)&&!completed.has(o.status))
   throw Error('LIMIT Binance trả trạng thái chưa rõ '+o.status);
  this.log('LIMIT_PENDING','LIMIT '+side+' '+plan.qtyBTC+' '+this.symbol+' @'+price+
   ' đã gửi Binance; chờ khớp tối đa '+c.limitWaitSeconds+' giây; GTD dự phòng 11 phút');
  if(completed.has(o.status))await this.finalizeLimit(o);
  return this.snapshot();
 };
 BrowserFutures.prototype.finalizeLimit=async function(raw,{allowClosedPosition=false}={}){
  const p=this.pendingLimit;
  if(!p)throw Error('Thiếu checkpoint LIMIT để xác minh');
  const o=checkOrder(raw,p),qty=Number(o.executedQty);
  if(!completed.has(o.status))throw Error('LIMIT vẫn đang mở; không được dựng STOP');
  const intent=existsSync(this.intentPath)?JSON.parse(readFileSync(this.intentPath,'utf8')):null;
  // A previous partial-fill close may already have reached Binance. Polling
  // through HALT may read it again, but must never submit that MARKET twice.
  if(intent?.phase==='LIMIT_PARTIAL_CLOSE_SENDING'){
   if(intent.clientId!==p.clientId||String(intent.orderId)!==String(p.orderId)||
      !intent.exitId||!near(intent.filledQty,qty))
    throw Error('Checkpoint đóng LIMIT một phần không khớp; cần đối soát thủ công');
   const close=await this.api.get('/fapi/v1/order',{symbol:this.symbol,origClientOrderId:intent.exitId});
   if(close?.symbol!==this.symbol||close.clientOrderId!==intent.exitId||
      close.positionSide!=='BOTH'||close.type!=='MARKET'||close.side!==closeSide(p.side)||
      close.status!=='FILLED'||!(close.reduceOnly===true||close.reduceOnly==='true')||
      !near(close.executedQty,qty))
    throw Error('Lần đóng LIMIT một phần trước chưa xác minh; không gửi MARKET lần hai');
   const flat=await this.inspect();
   if(flat.positionBTC!==0||flat.openOrders||flat.openAlgos)
    throw Error('Chưa xác minh FLAT sau lần đóng LIMIT một phần trước');
   try{this.registerRealOrder({orderId:close.orderId,groupId:p.clientId,
    clientId:intent.exitId,role:'CLOSE',side:closeSide(p.side)});}
   catch(e){this.log('HISTORY_FAILED','Đã xác minh đóng LIMIT; chưa ghi lịch sử: '+e.message);}
   this.saveIntent({phase:'CLEARED',at:Date.now()});
   this.pendingLimit=null;this.restoredPendingLimit=false;this.limitCancelUncertain=false;
   this.log('LIMIT_PARTIAL_CLOSED','Binance xác nhận '+this.symbol+' FLAT sau lần đóng trước; không gửi MARKET lại');
   return;
  }
  this.log('LIMIT_RESULT','Binance xác nhận trạng thái kết thúc LIMIT '+o.status,{orderId:p.orderId,clientId:p.clientId,status:o.status,executedQty:qty,price:p.price,orderType:'LIMIT'});
  const snap=await this.inspect();
  if(allowClosedPosition&&qty>0&&snap.positionBTC===0)
   return await reconcileAlreadyClosedLimit(this,p,o);
  if(snap.openOrders||snap.openAlgos||snap.hasOtherPositions)
   throw Error('Binance còn lệnh khác sau khi LIMIT kết thúc');
  if(qty===0){
   if(snap.positionBTC!==0)throw Error('LIMIT không khớp nhưng còn vị thế '+this.symbol);
   this.pendingLimit=null;this.restoredPendingLimit=false;this.limitCancelUncertain=false;
   this.saveIntent({phase:'CLEARED',at:Date.now()});
   this.log('LIMIT_EXPIRED','LIMIT không khớp; chỉ xét tín hiệu giao cắt tiếp theo');
   return;
  }
  if(Math.sign(snap.positionBTC)!==(p.side==='LONG'?1:-1)||
     !near(Math.abs(snap.positionBTC),qty))
   throw Error('Vị thế '+this.symbol+' khác lượng LIMIT đã khớp trên Binance');
  if(o.status==='FILLED'&&near(qty,p.qty)){
   // The exchange has definitively finished this LIMIT. Persist and clear
   // pending BEFORE protection; failed STOP must not strand an already
   // filled position behind a stale pendingLimit guard.
   this.saveIntent({...p,phase:'LIMIT_FILLED',filledQty:qty});
   this.pendingLimit=null;this.restoredPendingLimit=false;this.limitCancelUncertain=false;
   const coordinator=new ProtectionCoordinator({symbol:this.symbol,api:this.api,
    checkpoint:new ProtectionCheckpoint(this.protectionPath),
    settings:this.config,notify:n=>this.log('CRITICAL',n.reason)});
   const result=await coordinator.protectConfirmedEntry({
    entryOrderId:p.orderId,side:p.side,stepSize:p.stepSize,
    tickSize:p.tickSize,clientPrefix:p.clientId});
   this.saveIntent({phase:'PROTECTED',clientId:p.clientId,orderId:p.orderId});
   this.activeProtection=result;
   // History DB errors must never block the STOP/TP protection path.
   try{this.registerRealOrder({orderId:p.orderId,groupId:p.clientId,
    clientId:p.clientId,role:'ENTRY',side:p.side==='LONG'?'BUY':'SELL'});}
   catch(e){this.log('HISTORY_FAILED','LIMIT đã bảo vệ nhưng chưa ghi lịch sử: '+e.message);}
   this.log('LIMIT_PROTECTED','LIMIT '+this.symbol+' khớp đủ '+qty+'; xác nhận STOP + 3 TP');
   this.recordVerifiedSignal({orderId:p.orderId,clientId:p.clientId,signal:{
    side:p.side,barTime:p.signalBarTime,candleClose:p.signalClose,
    triggerPrice:p.signalTriggerPrice,crossPrice:p.signalCrossMA
   }});
   this.notifySquareProtected(result);
   return;
  }
  // If less than intended was filled, close only the verified executed BTC
  // rather than leaving an unprotected sub-lot without sufficient 3 TP.
  const verify=await this.inspect();
  if(!near(Math.abs(verify.positionBTC),qty)||verify.openOrders||verify.openAlgos)
   throw Error('Không thể xác minh vị thế LIMIT khớp một phần trước emergency close');
  const exitId=(this.symbol==='BTCUSDT'?'OCCBTC-':'OCCM-')+randomBytes(7).toString('hex');
  this.saveIntent({...p,phase:'LIMIT_PARTIAL_CLOSE_SENDING',
   filledQty:qty,exitId});
  const ack=await this.api.post('/fapi/v1/order',{
   symbol:this.symbol,side:closeSide(p.side),positionSide:'BOTH',
   type:'MARKET',reduceOnly:'true',quantity:String(qty),
   newClientOrderId:exitId,newOrderRespType:'RESULT'});
  if(!ack?.orderId||ack.status!=='FILLED')
   throw Error('Chốt phần LIMIT khớp chưa được Binance xác nhận');
  const v=await this.api.get('/fapi/v1/order',{symbol:this.symbol,orderId:ack.orderId});
  if(v.clientOrderId!==exitId||v.status!=='FILLED'||
    !(v.reduceOnly===true||v.reduceOnly==='true')||!near(v.executedQty,qty))
   throw Error('Binance chốt LIMIT khớp một phần chưa xác minh reduceOnly');
  const flat=await this.inspect();
  if(flat.positionBTC!==0||flat.openOrders||flat.openAlgos)
   throw Error('Binance chưa FLAT sau chốt LIMIT một phần');
  // Persist real Binance exit order ID: P&L must be computed from actual fills,
  // not the LIMIT reference price or an assumed zero-fee close.
  this.registerRealOrder({orderId:ack.orderId,groupId:p.clientId,
   clientId:exitId,role:'CLOSE',side:closeSide(p.side)});
  this.pendingLimit=null;this.restoredPendingLimit=false;this.limitCancelUncertain=false;
  this.saveIntent({phase:'CLEARED',at:Date.now()});
  this.log('LIMIT_PARTIAL_CLOSED','LIMIT '+this.symbol+' khớp '+qty+'; đã chốt reduceOnly, chờ tín hiệu mới');
 };
 BrowserFutures.prototype.monitorPendingLimit=async function({cancelNow=false,allowClosedPosition=false,retryConfirmedCancel=false}={}){
  if(this.connecting)throw Error('Đang xác minh kết nối và Order ID; chưa được đối soát LIMIT');
  if(!this.pendingLimit||!this.api)return;
  const p=this.pendingLimit;
  let mutated=false;
  try{
   let o=await readVerifiedLimit(this,p);
   if(completed.has(o.status))return await this.finalizeLimit(o,{allowClosedPosition});
   if(!live.has(o.status))throw Error('Binance LIMIT trạng thái không rõ '+o.status);
   if(this.limitCancelUncertain){
    if(!retryConfirmedCancel)throw Error('Lần hủy LIMIT trước không rõ kết quả; không gửi hủy lần hai khi chưa tự đối soát trên Binance');
    await verifyCancelRetry(this,p,o);
    cancelNow=true;
   }
   if(!cancelNow&&Date.now()<p.expiresAt&&o.status==='NEW')return;
   // Partial fills also trigger immediate cancellation so the size cannot
   // increase after a STOP is installed.
   const reason=this.limitCancelUncertain?'Đối soát xác minh LIMIT vẫn mở sau lần hủy trước':
    cancelNow?'Người dùng tắt AUTO / yêu cầu hủy':o.status==='PARTIALLY_FILLED'?'Khớp một phần: ngăn tăng vị thế':'Hết thời gian chờ LIMIT';
   this.log('LIMIT_CANCEL_SENDING',reason,{reason,orderId:p.orderId,clientId:p.clientId,status:o.status,executedQty:Number(o.executedQty)});
   const cancelTime=()=>this.api.exchangeNow?.()??Date.now();
   const cancelIntent={...p,phase:'LIMIT_CANCEL_SENDING',cancelAttemptAt:cancelTime(),cancelObservedAt:null};
   this.saveIntent(cancelIntent);
   this.limitCancelUncertain=true;
   mutated=true;
   try{
    await this.api.del('/fapi/v1/order',{symbol:this.symbol,orderId:p.orderId,origClientOrderId:p.clientId});
   }finally{
    this.saveIntent({...cancelIntent,cancelObservedAt:Math.max(cancelIntent.cancelAttemptAt,cancelTime())});
   }
   o=await readVerifiedLimit(this,p);
   if(!completed.has(o.status))throw Error('LIMIT chưa dừng sau cancel');
   await this.finalizeLimit(o,{allowClosedPosition});
  }catch(e){
   this.halted=true;this.armed=false;this.error='LIMIT chưa đối soát: '+e.message;
   this.log('LIMIT_HALTED',this.error+(mutated?' · Không thử gửi hủy lệnh lần hai':''));
   // Once a terminal full fill releases pending, a failed STOP must not leave
   // an unprotected position silently. Existing verified STOPs are preserved.
   if(!this.pendingLimit){
    try{await this.emergencyCloseIfUnprotected();}
    catch(recovery){this.log('CRITICAL','Không xác minh được bảo vệ/đóng '+this.symbol+': '+recovery.message);}
   }
   throw e;
  }
 };
 BrowserFutures.prototype.cancelOpenLimit=async function(){
  if(!this.pendingLimit)throw Error('Không có LIMIT OCC đang chờ');
  if(this.busy||this.connecting)throw Error('OCC đang kết nối/xử lý lệnh LIMIT, không gửi hủy trùng');
  this.busy=true;
  try{return await this.monitorPendingLimit({cancelNow:true});}
  finally{this.busy=false;}
 };
 BrowserFutures.prototype.pollLimit=async function(){
  if(!this.pendingLimit||this.busy||this.connecting||!this.api)return;
  this.busy=true;
  // HALT blocks new entries, not risk management for an already accepted one.
  try{await this.monitorPendingLimit({cancelNow:!this.restoredPendingLimit&&(this.halted||!this.armed)});}
  catch(e){this.log('LIMIT_MONITOR_ERROR',e.message);}
  finally{this.busy=false;}
 };
}
