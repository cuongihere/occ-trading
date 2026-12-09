import {isSameEntryRef} from './futures-adopt-position.mjs';
// Close on a breached missing STOP or final target only after a signed audit proves the
// remaining position and every fill since entry belong to this OCC trade.
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';
import {isEntryPrefix} from './futures-closed-checkpoint.mjs';

const phase='PROTECTIVE_MARKET_SENDING';
const readIntent=s=>JSON.parse(readFileSync(s.intentPath,'utf8'));
const positive=n=>Number.isFinite(Number(n))&&Number(n)>0;
const id=n=>(typeof n==='string'||Number.isSafeInteger(n))&&/^[1-9]\d*$/.test(String(n));
const yes=n=>n===true||n==='true';
const sellOrBuy=e=>e.side==='LONG'?'SELL':'BUY';
const stopReason=reason=>['STOP_MISSING','PARTIAL_STOP'].includes(reason);
const continuation=reason=>['PARTIAL_STOP','PARTIAL_TP3'].includes(reason);
const supported=reason=>['MISSING','FILLED','STOP_MISSING'].includes(reason)||continuation(reason);
function matchingReceipt(prior,reason,triggerPrice,qty,tolerance){
 if(!continuation(reason))return true;
 const previous=prior?.protectivePartialFills?.at(-1);
 return previous?.role===(stopReason(reason)?'SL':'TP3')&&
  (stopReason(reason)?previous.reason==='STOP_MISSING':['MISSING','FILLED'].includes(previous.reason))&&
  Number(previous.triggerPrice)===Number(triggerPrice)&&positive(previous.executedQty)&&
  qty<=Number(previous.quantity)-Number(previous.executedQty)+tolerance;
}
function requireProof(ok,message){if(!ok)throw Error('Đối soát lệnh đóng bảo vệ: '+message);}
function assertEntry(s,entry){
 const saved=new ProtectionCheckpoint(s.protectionPath).load()?.entry;
 requireProof(s.api&&s.busy&&s.environment==='production'&&entry?.symbol===s.symbol&&
  ['LONG','SHORT'].includes(entry.side)&&isSameEntryRef(entry,entry.orderId)&&isEntryPrefix(s.symbol,entry.clientPrefix)&&
  positive(entry.entryPrice)&&positive(entry.qty)&&saved?.symbol===entry.symbol&&saved.side===entry.side&&
  String(saved.orderId)===String(entry.orderId)&&saved.clientPrefix===entry.clientPrefix&&
  Number(saved.entryPrice)===Number(entry.entryPrice)&&Number(saved.qty)===Number(entry.qty),
  'checkpoint lệnh vào đã thay đổi.');
}
function boundIntent(prior,entry){
 return prior?.clientId===entry.clientPrefix&&(!prior.symbol||prior.symbol===entry.symbol)&&
  (prior.orderId==null||String(prior.orderId)===String(entry.orderId))&&!prior.closeId;
}
function unavailableQuote(message){
 const error=Error('Đối soát lệnh đóng bảo vệ: '+message);
 error.code='OCC_QUOTE_UNAVAILABLE';return error;
}
function assertIntentUnchanged(s,record){
 requireProof(JSON.stringify(readIntent(s))===JSON.stringify(record),'có thao tác khác đang xử lý.');
}
function definiteReject(error){
 return /Binance POST \/fapi\/v1\/order HTTP 4\d\d \(code -(?:1111|2022|4003|4004|4005|4023|4164)\)/.test(error.message);
}
async function twiceFlat(s){
 for(let i=0;i<2;i++){
  const a=await s.inspect();
  requireProof(a?.symbol===s.symbol&&a.positionSourcesAgree===true&&a.dualSidePosition===false&&
   a.positionBTC===0&&a.accountPositionBTC===0&&a.openOrders===0,
   'chờ Binance xác nhận vị thế đã đóng hết.');
 }
}
// Preserve an IOC/market execution that ended after filling only part of the
// requested amount. The next pass must audit every trade since the original
// OCC entry, including this receipt, before it can submit another order.
async function recordTerminalPartial(s,record,order){
 const entry=record.entry,quantity=Number(record.quantity),executedQty=Number(order.executedQty);
 const reason=continuation(record.reason)?record.previousIntent.protectivePartialFills.at(-1).reason:record.reason;
 const receipt={role:record.role,reason,triggerPrice:Number(record.triggerPrice),orderId:String(order.orderId),
  clientId:record.closeId,quantity,executedQty};
 const trades=await s.api.get('/fapi/v1/userTrades',{symbol:s.symbol,orderId:receipt.orderId,limit:1000});
 const tolerance=Math.min(s.filters.stepSize*1e-5,1e-7);
 requireProof(positive(order.avgPrice)&&Array.isArray(trades)&&trades.length>0&&trades.length<1000&&
  new Set(trades.map(t=>String(t.id))).size===trades.length&&trades.every(t=>id(t.id)&&
   t.symbol===s.symbol&&t.positionSide==='BOTH'&&t.side===sellOrBuy(entry)&&
   String(t.orderId)===receipt.orderId&&positive(t.qty))&&
  Math.abs(trades.reduce((sum,t)=>sum+Number(t.qty),0)-executedQty)<=tolerance,
  'chưa xác minh đủ các lần khớp của lệnh MARKET khớp một phần.');
 const a=await s.inspect(),amount=a?.positionBTC;
 requireProof(a?.symbol===s.symbol&&a.dualSidePosition===false&&a.positionSourcesAgree===true&&
  amount===a.accountPositionBTC&&a.openOrders===0&&
  (amount===0||Math.sign(amount)===(entry.side==='LONG'?1:-1)&&
   Math.abs(amount)<=quantity-executedQty+tolerance&&Math.abs(a.entryPrice-entry.entryPrice)<s.filters.tickSize*.50001),
  'chưa xác minh được vị thế còn lại sau khi MARKET khớp một phần.');
 const previous=record.previousIntent.protectivePartialFills||[];
 requireProof(Array.isArray(previous)&&!previous.some(r=>r.clientId===receipt.clientId||r.orderId===receipt.orderId),
  'biên nhận khớp một phần bị trùng.');
 assertIntentUnchanged(s,record);
 s.saveIntent({...record.previousIntent,protectivePartialFills:[...previous,receipt]});
 try{s.registerRealOrder({orderId:receipt.orderId,groupId:entry.clientPrefix,clientId:receipt.clientId,role:receipt.role,side:order.side});}
 catch(error){s.log('HISTORY_ERROR',s.symbol+' · Chưa ghi được P&L cho lệnh '+receipt.orderId+': '+error.message);}
 s.log('AUTO_EXIT_PARTIAL',s.symbol+' · '+receipt.role+' khớp '+executedQty+'/'+quantity+' rồi kết thúc. Đang đối soát lượng còn lại.');
 const error=Error(s.symbol+' · Đã lưu lượng MARKET khớp một phần; sẽ đối soát lại trước lệnh kế tiếp.');
 error.code='OCC_EXIT_PARTIAL';throw error;
}
// Runs under the session lock. This path only queries the recorded client ID.
// After it returns true, the caller runs the normal flat cleanup in the same pass.
export async function recoverProtectiveExit(s){
 const record=readIntent(s);
 requireProof(record?.phase===phase&&record?.symbol===s.symbol&&isEntryPrefix(s.symbol,record.closeId)&&
  record.closeId!==record.entry?.clientPrefix&&supported(record.reason)&&
  record.role===(stopReason(record.reason)?'SL':'TP3')&&record.previousIntent?.phase!==phase&&
  record.entry&&record.oldClientId===record.entry.clientPrefix&&boundIntent(record.previousIntent,record.entry)&&
  positive(record.quantity)&&Number(record.quantity)<=Number(record.entry?.qty)&&
  matchingReceipt(record.previousIntent,record.reason,record.triggerPrice,Number(record.quantity),Math.min(s.filters.stepSize*1e-5,1e-7)),
  'thiếu hồ sơ lệnh đóng.');
 const entry=record.entry;
 assertEntry(s,entry);
 const {symbol}=s,qty=Number(record.quantity);
 const order=await s.api.get('/fapi/v1/order',{symbol,origClientOrderId:record.closeId}).catch(async error=>{
  if(!record.rejected||!/Binance GET \/fapi\/v1\/order HTTP 4\d\d \(code -2013\)/.test(error.message))throw error;
  // This POST was explicitly rejected. Restore its original recovery path;
  // every later submission requires a completely fresh position and fill audit.
  assertIntentUnchanged(s,record);s.saveIntent(record.previousIntent);
  throw Error(s.symbol+' · Binance xác nhận lệnh MARKET '+record.role+' bị từ chối và không tồn tại; sẽ kiểm tra lại vị thế.');
 });
 requireProof(order?.symbol===symbol&&id(order.orderId)&&String(order.orderId)!==String(entry.orderId)&&
  order.clientOrderId===record.closeId&&order.positionSide==='BOTH'&&order.side===sellOrBuy(entry)&&
  order.type==='MARKET'&&yes(order.reduceOnly)&&!yes(order.closePosition)&&Number(order.origQty)===qty,
  'lệnh thực thi trên Binance khác lệnh đã gửi.');
 if(['EXPIRED','EXPIRED_IN_MATCH','CANCELED','REJECTED'].includes(order.status)&&
  order.executedQty!=null&&String(order.executedQty).trim()!==''&&Number(order.executedQty)===0){
  assertIntentUnchanged(s,record);s.saveIntent(record.previousIntent);
  throw Error(s.symbol+' · Lệnh MARKET '+record.role+' đã kết thúc với 0 khớp; sẽ kiểm tra lại vị thế.');
 }
 if(['EXPIRED','EXPIRED_IN_MATCH','CANCELED'].includes(order.status)&&positive(order.executedQty)&&Number(order.executedQty)<qty)
  return recordTerminalPartial(s,record,order);
 requireProof(order.status==='FILLED'&&Number(order.executedQty)===qty&&positive(order.avgPrice),
  'chưa xác minh lệnh chốt hết đã FILLED; giữ SL và chờ đối soát.');
 await twiceFlat(s);
 assertIntentUnchanged(s,record);
 try{s.registerRealOrder({orderId:order.orderId,groupId:entry.clientPrefix,clientId:record.closeId,role:record.role,side:order.side});}
 catch(error){s.log('HISTORY_ERROR',s.symbol+' · Chưa ghi được P&L cho lệnh '+record.role+' '+order.orderId+': '+error.message);}
 s.saveIntent({...record.previousIntent,protectiveExitFill:{role:record.role,orderId:String(order.orderId),clientId:record.closeId,quantity:qty}});
 s.log('AUTO_EXIT_FILLED',s.symbol+' · Binance xác nhận '+record.role+' đóng '+qty+' còn lại ở '+order.avgPrice+'.');
 return true;
}
// reason FILLED requires a verified Binance TP3 child order. MISSING requires
// a proven absent/cancelled TP3 AND current contract price at target.
// STOP_MISSING requires a proven absent/cancelled stop and an adverse price at its trigger.
export async function settleProtectiveExit(s,{entry,triggerPrice,remainingQty,reason,verify}){
 assertEntry(s,entry);s.assertNoPendingStepStop();
 const prior=readIntent(s),qty=Number(remainingQty),step=Number(s.filters?.stepSize);
 const lots=Math.round(qty/step);
 requireProof(prior.phase!==phase&&boundIntent(prior,entry)&&positive(qty)&&qty<=Number(entry.qty)&&
  positive(triggerPrice)&&supported(reason)&&step>0&&matchingReceipt(prior,reason,triggerPrice,qty,Math.min(step*1e-5,1e-7))&&
  qty>=s.filters.minQty&&qty<=s.filters.maxQty&&Number.isSafeInteger(lots)&&
  Math.abs(lots*step-qty)<=Math.min(step*1e-6,Number.EPSILON*qty*2),
  'khối lượng hoặc trạng thái lệnh đang chờ chưa rõ.');
 let quoteTime;
 const role=stopReason(reason)?'SL':'TP3';
 if(reason==='MISSING'||reason==='STOP_MISSING'){
  const quote=await s.api.get('/fapi/v1/ticker/price',{symbol:s.symbol}).catch(error=>{
   throw unavailableQuote(s.symbol+' · Chưa đọc được giá hợp đồng: '+error.message);
  });
  quoteTime=Number(quote?.time);
  const age=s.api.exchangeNow()-quoteTime;
  if(quote?.symbol!==s.symbol||!positive(quote.price)||!Number.isFinite(age)||age < -1000||age>5000)
   throw unavailableQuote('giá hợp đồng '+role+' đã cũ hoặc sai mã.');
  const triggerOnRise=(entry.side==='LONG')===(role==='TP3');
  if(triggerOnRise?Number(quote.price)<triggerPrice:Number(quote.price)>triggerPrice)return false;
 }
 const fresh=await verify();
 requireProof(fresh&&String(fresh.entryOrderId)===String(entry.orderId)&&
  Number(fresh.remainingQty)===qty&&Number(fresh.triggerPrice)===Number(triggerPrice)&&fresh.reason===reason,
  'vị thế hoặc lệnh '+role+' đã thay đổi; không gửi MARKET.');
 if(quoteTime!==undefined){
  const age=s.api.exchangeNow()-quoteTime;
  if(!Number.isFinite(age)||age < -1000||age>5000)
   throw unavailableQuote('giá '+role+' quá hạn trong khi xác minh vị thế, sẽ kiểm tra lại.');
 }
 assertIntentUnchanged(s,prior);
 const closeId=(s.symbol==='BTCUSDT'?'OCCBTC-':'OCCM-')+randomBytes(7).toString('hex');
 const record={phase,symbol:s.symbol,entry:{...entry},oldClientId:entry.clientPrefix,role,previousIntent:prior,closeId,
  quantity:qty,reason,triggerPrice,at:s.api.exchangeNow()};
 s.saveIntent(record);
 try{
  await s.api.post('/fapi/v1/order',{symbol:s.symbol,side:sellOrBuy(entry),positionSide:'BOTH',
   type:'MARKET',reduceOnly:'true',quantity:String(qty),newClientOrderId:closeId,newOrderRespType:'RESULT'});
 }catch(error){
  if(definiteReject(error))s.saveIntent({...record,rejected:true});
  // Even on timeout the POST might have filled. Never send a second close.
  s.log('AUTO_EXIT_READBACK',s.symbol+' · Đang tra lệnh đóng '+role+' '+closeId+' trên Binance: '+error.message);
 }
 return recoverProtectiveExit(s);
}
