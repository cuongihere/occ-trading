// A newly adopted position can already be through one of its configured levels.
// A signed -2021 on its native exit allows a fresh price test, not a replay of a chart touch.
import {randomBytes} from 'node:crypto';

const terminal=new Set(['FILLED','EXPIRED','EXPIRED_IN_MATCH','CANCELED','REJECTED']);
const active=new Set(['NEW','PARTIALLY_FILLED','PENDING_NEW']);
const positive=n=>(typeof n==='string'||typeof n==='number')&&Number.isFinite(Number(n))&&Number(n)>0;
const id=n=>(typeof n==='string'||Number.isSafeInteger(n))&&/^[1-9]\d*$/.test(String(n));
const yes=x=>x===true||x==='true';
const opposite=e=>e.side==='LONG'?'SELL':'BUY';
const validClient=(s,client)=>new RegExp('^'+(s.symbol==='BTCUSDT'?'OCCBTC':'OCCM')+'-[a-f0-9]{14}$').test(client);
function check(ok,message){if(!ok)throw Error('Thoát vị thế vừa tiếp quản: '+message);}
function bound(s,e,r){
 return r?.version===1&&r.symbol===s.symbol&&r.entryRef===e.orderId&&r.entryPrefix===e.clientPrefix&&
  r.side===opposite(e)&&['SL','TP1','TP2','TP3'].includes(r.role)&&validClient(s,r.clientId)&&
  r.clientId!==e.clientPrefix&&positive(r.quantity)&&Number(r.quantity)<=Number(e.qty)&&positive(r.trigger);
}
function liveAmount(s,e,a){
 const side=e.side==='LONG'?1:-1;
 check(a?.symbol===s.symbol&&a.dualSidePosition===false&&a.positionSourcesAgree===true&&
  Number.isFinite(a.positionBTC)&&a.positionBTC===a.accountPositionBTC&&Math.sign(a.positionBTC)===side&&
  Number(a.entryPrice)===Number(e.entryPrice)&&Math.abs(a.positionBTC)===Number(e.qty),
  'vị thế đã đổi so với hồ sơ nhận quản lý');
 return Math.abs(a.positionBTC);
}
function fresh(s,stamp){
 const age=s.api.exchangeNow()-Number(stamp);
 check(Number.isFinite(age)&&age>=-1000&&age<=5000,'giá hợp đồng quá hạn; đợi xác minh lại');
}
function safeQty(s,qty){
 const step=Number(s.filters?.stepSize),min=Number(s.filters?.minQty);
 const max=Number(s.filters?.maxQty??Infinity);
 const clipped=Math.min(qty,max);
 const units=Math.round(clipped/step);
 check(positive(step)&&Number.isSafeInteger(units)&&units>0&&clipped>=min&&
  Math.abs(clipped-units*step)<=step*1e-7,'khối lượng chưa khớp bước đặt lệnh Binance');
 return clipped;
}
const rejected=e=>/Binance POST \/fapi\/v1\/order HTTP 4\d\d \(code -(?:1021|1102|1111|2010|2021|2022|4003|4004|4005|4023|4164)\)/.test(e.message);
async function receipt(s,e,r,save){
 check(bound(s,e,r),'hồ sơ lệnh MARKET chưa khớp vị thế');
 const api=s.api,symbol=s.symbol;
 let o;
 try{o=await api.get('/fapi/v1/order',{symbol,origClientOrderId:r.clientId});}
 catch(err){
  if(r.rejected===true&&/Binance GET \/fapi\/v1\/order HTTP 4\d\d \(code -2013\)/.test(err.message)){
   await save(null);throw Error('Binance đã từ chối MARKET. App sẽ kiểm tra lại mức '+r.role);
  }
  throw err;
 }
 check(o?.symbol===symbol&&o.clientOrderId===r.clientId&&id(o.orderId)&&(!r.orderId||String(o.orderId)===r.orderId)&&
  o.side===r.side&&o.positionSide==='BOTH'&&o.type==='MARKET'&&yes(o.reduceOnly)&&!yes(o.closePosition)&&
  Number(o.origQty)===r.quantity,'lệnh Binance khác ID, chiều hoặc khối lượng đã ghi');
 if(active.has(o.status))throw Error('Binance đang xử lý lệnh '+r.role+' #'+o.orderId+'; đợi khớp');
 check(terminal.has(o.status)&&o.executedQty!=null&&String(o.executedQty).trim()!==''&&
  Number.isFinite(Number(o.executedQty))&&Number(o.executedQty)>=0&&Number(o.executedQty)<=r.quantity,'trạng thái lệnh chưa xác minh');
 const qty=Number(o.executedQty);
 if(!qty){
  check(o.status!=='FILLED','lệnh FILLED thiếu khối lượng');await save(null);
  throw Error('Lệnh '+r.role+' đã kết thúc chưa khớp; đợi kiểm tra lại vị thế');
 }
 check((o.status!=='FILLED'||qty===r.quantity)&&positive(o.avgPrice),'lệnh đóng chưa xác nhận giá khớp thực tế');
 const trades=await api.get('/fapi/v1/userTrades',{symbol,orderId:String(o.orderId),limit:1000});
 check(Array.isArray(trades)&&trades.length>0&&trades.length<1000&&
  new Set(trades.map(t=>String(t.id))).size===trades.length&&trades.every(t=>t.symbol===symbol&&
  (typeof t.id==='string'||Number.isSafeInteger(t.id))&&/^\d+$/.test(String(t.id))&&String(t.orderId)===String(o.orderId)&&
  t.side===r.side&&t.positionSide==='BOTH'&&positive(t.qty))&&
  Math.abs(trades.reduce((v,t)=>v+Number(t.qty),0)-qty)<Math.max(Number.EPSILON*qty*trades.length*2,Number(s.filters.stepSize)*1e-6),
  'lượt khớp đã ký chưa đủ để xác minh khối lượng MARKET');
 return {role:r.role,orderId:String(o.orderId),clientId:r.clientId,qty,side:o.side,status:o.status};
}
export async function settleAdoptionTarget(s,{entry,role,request,state,save,verifyPosition}){
 check(s.busy&&s.api&&s.environment==='production'&&entry?.adoption&&entry.symbol===s.symbol&&
  ['LONG','SHORT'].includes(entry.side)&&positive(entry.qty)&&positive(entry.entryPrice)&&typeof save==='function','thiếu phiên nhận quản lý');
 if(state)return receipt(s,entry,state,save);
 check(typeof verifyPosition==='function'&&['SL','TP1','TP2','TP3'].includes(role)&&request?.symbol===s.symbol&&
  request.side===opposite(entry)&&request.positionSide==='BOTH'&&request.workingType==='CONTRACT_PRICE'&&
  request.clientAlgoId===(entry.algoPrefix||entry.clientPrefix)+'-'+role&&positive(request.triggerPrice)&&
  (role==='SL'?request.type==='STOP_MARKET'&&yes(request.closePosition):request.type==='TAKE_PROFIT_MARKET'&&yes(request.reduceOnly)&&positive(request.quantity)),
  'mức kích hoạt khác kế hoạch SL/TP');
 const api=s.api,symbol=s.symbol;
 const before=liveAmount(s,entry,await verifyPosition());
 const quote=await api.get('/fapi/v1/ticker/price',{symbol});
 check(quote?.symbol===symbol&&positive(quote.price)&&positive(quote.time),'chưa đọc được giá hợp đồng');
 fresh(s,quote.time);
 const trigger=Number(request.triggerPrice),rise=(entry.side==='LONG')===(role!=='SL');
 if(rise?Number(quote.price)<trigger:Number(quote.price)>trigger)return null;
 const current=liveAmount(s,entry,await verifyPosition());
 check(api===s.api&&current===before,'vị thế hoặc kết nối vừa đổi');
 fresh(s,quote.time);
 const qty=safeQty(s,role==='SL'||role==='TP3'?current:Math.min(current,Number(request.quantity)));
 const clientId=(symbol==='BTCUSDT'?'OCCBTC-':'OCCM-')+randomBytes(7).toString('hex');
 const r={version:1,symbol,entryRef:entry.orderId,entryPrefix:entry.clientPrefix,role,side:opposite(entry),
  quantity:qty,trigger,clientId,at:api.exchangeNow()};
 await save(r);
 let ack;
 try{
  ack=await api.post('/fapi/v1/order',{symbol,positionSide:'BOTH',side:r.side,type:'MARKET',reduceOnly:'true',
   quantity:String(qty),newClientOrderId:clientId,newOrderRespType:'RESULT'});
 }catch(err){
  if(rejected(err)){r.rejected=true;await save(r);}
  s.log?.('ADOPTION_EXIT_READBACK',symbol+' · Đang xác minh lần gửi '+role+' theo ID '+clientId);
 }
 if(ack?.clientOrderId===clientId&&id(ack.orderId)){r.orderId=String(ack.orderId);await save(r);}
 return receipt(s,entry,r,save);
}
