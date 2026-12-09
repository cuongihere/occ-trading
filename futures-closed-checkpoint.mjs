import {isPositionReference,assertAdoptedBinding} from './futures-adopt-position.mjs';
// Explicit, read-only recovery when a completed protection checkpoint and
// the last local intent were written at different stages of the same trade.
import {reversalProtection} from './futures-reversal-recovery.mjs';
import {verifyEmptySymbol} from './futures-flat-proof.mjs';
import {matchesManagedStop} from './futures-managed-stop.mjs';

const entryPhases=new Set(['ENTRY_ACK','LIMIT_FILLED','PROTECTION_REPAIR_START','PROTECTED']);
const manualPhases=new Set(['MANUAL_MARKET_SENDING','MANUAL_ALGO_CLEARING','MANUAL_TP_CANCEL_SENDING']);
const emergencyPhases=new Set(['EMERGENCY_CLOSE_SENDING','EMERGENCY_CLOSED']);
const terminalAlgos=new Set(['CANCELED','EXPIRED','FINISHED','REJECTED']);
const sameId=(first,second)=>first!=null&&second!=null&&String(first)===String(second);
const samePositive=(first,second)=>Number(first)>0&&Number(first)===Number(second);
const yes=value=>value===true||value==='true';

export function isEntryPrefix(symbol,clientId){
 const pattern=symbol==='BTCUSDT'?/^OCCBTC-[a-f0-9]{14}$/:/^OCCM-[a-f0-9]{14}$/;
 return pattern.test(clientId||'');
}

export async function verifyAlreadyClosedProtection(service,managed,intent,{allowOwnedOrphans=false}={}){
 const symbol=service.symbol,api=service.api,phase=intent?.phase;
 const reason=message=>Error(symbol+' · '+(phase||'thiếu intent')+' · '+message);
 const {entry,expected,closeSide}=reversalProtection(service,managed);
 if(!isEntryPrefix(symbol,entry.clientPrefix)||(!isPositionReference(entry)&&!/^\d+$/.test(String(entry.orderId)))||
    (intent?.symbol!=null&&intent.symbol!==symbol))
  throw reason('Mã hoặc định danh giao dịch khác checkpoint OCC');
 const manual=manualPhases.has(phase),emergency=emergencyPhases.has(phase);
 if(intent&&phase!=='CLEARED'&&!entryPhases.has(phase)&&!manual&&!emergency)
  throw reason('Cần xác minh kết quả thao tác đang dang dở');
 if(entryPhases.has(phase)||emergency||manual||
    (phase==='CLEARED'&&(intent.clientId!=null||intent.orderId!=null))){
  const matches=manual?intent.oldClientId===entry.clientPrefix:
    intent.clientId===entry.clientPrefix&&sameId(intent.orderId,entry.orderId);
  if(!matches)
   throw reason('Intent và checkpoint ghi hai lệnh vào khác nhau');
  if((intent.oldEntryId!=null&&!sameId(intent.oldEntryId,entry.orderId))||
     (intent.side!=null&&intent.side!==entry.side)||
     (intent.algoPrefix!=null&&intent.algoPrefix!==(entry.algoPrefix||entry.clientPrefix))||
     (intent.filledQty!=null&&!samePositive(intent.filledQty,entry.qty)))
   throw reason('Chi tiết lệnh khác checkpoint OCC');
 }
 if(entry.adoption)assertAdoptedBinding(service,entry);
 else {
 const order=await api.get('/fapi/v1/order',{symbol,orderId:entry.orderId});
 if(order?.symbol!==symbol||!sameId(order.orderId,entry.orderId)||
    order.clientOrderId!==entry.clientPrefix||order.positionSide!=='BOTH'||
    order.side!==(entry.side==='LONG'?'BUY':'SELL')||order.status!=='FILLED'||
    !['LIMIT','MARKET'].includes(order.type)||yes(order.reduceOnly)||yes(order.closePosition)||
    (phase==='LIMIT_FILLED'&&order.type!=='LIMIT')||(phase==='ENTRY_ACK'&&order.type!=='MARKET')||
    !samePositive(order.origQty,entry.qty)||!samePositive(order.executedQty,entry.qty)||
    !samePositive(order.avgPrice,entry.entryPrice))
  throw reason('Binance chưa xác nhận đúng lệnh vào OCC đã khớp đủ');
 }
 if(manual||emergency)
  await verifyExitIntent(api,symbol,entry,expected,closeSide,intent,reason);
 if(allowOwnedOrphans){
  for(let i=0;i<2;i++){
   const a=await service.inspect();
   if(a.symbol!==symbol||a.positionSourcesAgree!==true||a.positionBTC!==0||a.accountPositionBTC!==0||a.dualSidePosition!==false||a.openOrders!==0)
    throw reason('Binance chưa xác nhận FLAT');
  }
 }else await verifyEmptySymbol(service);
 if(service.api!==api||service.symbol!==symbol)throw reason('Kết nối đã thay đổi trong lúc đối soát');
}

async function verifyExitIntent(api,symbol,entry,expected,closeSide,intent,reason){
 const {phase}=intent,manual=manualPhases.has(phase);
 if(!isEntryPrefix(symbol,intent.closeId)||intent.closeId===entry.clientPrefix||
    (manual&&!['ALL','TP1','TP2','TP3'].includes(intent.role))||
    (manual&&phase!=='MANUAL_ALGO_CLEARING'&&!sameId(intent.oldEntryId,entry.orderId)))
  throw reason('Thiếu định danh lệnh thoát OCC');
 if(phase!=='MANUAL_TP_CANCEL_SENDING'){
  const close=await api.get('/fapi/v1/order',{symbol,origClientOrderId:intent.closeId});
  if(close?.symbol!==symbol||!close.orderId||sameId(close.orderId,entry.orderId)||
     close.clientOrderId!==intent.closeId||close.positionSide!=='BOTH'||
     close.side!==closeSide||close.type!=='MARKET'||!yes(close.reduceOnly)||close.status!=='FILLED'||
     !samePositive(close.origQty,close.executedQty)||Number(close.executedQty)>Number(entry.qty)||
     (phase!=='MANUAL_ALGO_CLEARING'&&!samePositive(close.executedQty,manual?intent.quantity:intent.qty))||
     (intent.closeOrderId!=null&&!sameId(close.orderId,intent.closeOrderId)))
   throw reason('Binance chưa xác nhận đúng lệnh đóng OCC đã khớp đủ');
 }
 if(phase==='MANUAL_ALGO_CLEARING'||phase==='MANUAL_TP_CANCEL_SENDING'){
  const leg=expected.get(String(intent.removingAlgoId));
  if(!leg||(phase==='MANUAL_TP_CANCEL_SENDING'&&(leg.role==='SL'||leg.role!==intent.role)))
   throw reason('Lệnh đang hủy khác SL/TP đã lưu');
  const algo=await api.get('/fapi/v1/algoOrder',{symbol,algoId:leg.id});
  if(algo?.symbol!==symbol||!sameId(algo.algoId,leg.id)||algo.clientAlgoId!==leg.clientId||
     algo.positionSide!=='BOTH'||algo.side!==closeSide||!terminalAlgos.has(algo.algoStatus)||
     (leg.role==='SL'?!matchesManagedStop(algo,leg):
      algo.orderType!=='TAKE_PROFIT_MARKET'||!yes(algo.reduceOnly)))
   throw reason('Binance chưa xác nhận SL/TP cũ đã kết thúc');
 }
}
