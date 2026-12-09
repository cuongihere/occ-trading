// Persist only exchange entry orders selected by an explicit per-symbol AUTO enable.
// This watcher never submits, amends or cancels an entry.
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const working=new Set(['NEW','PARTIALLY_FILLED','PENDING_NEW','ACCEPTED']);
const done=new Set(['FILLED','CANCELED','CANCELLED','EXPIRED','EXPIRED_IN_MATCH','REJECTED']);
const algoWorking=new Set(['NEW','ACCEPTED','PENDING_NEW','TRIGGERING']);
const algoEnded=new Set(['FINISHED','TRIGGERED','CANCELED','CANCELLED','EXPIRED','REJECTED']);
const knownTypes=new Set(['LIMIT','MARKET','STOP','STOP_MARKET','TAKE_PROFIT','TAKE_PROFIT_MARKET','TRAILING_STOP_MARKET']);
const yes=v=>v===true||v==='true';
const no=v=>v===false||v==='false';
const id=v=>(typeof v==='string'||Number.isSafeInteger(v))&&/^[1-9]\d*$/.test(String(v));
const tradeId=v=>(typeof v==='string'||Number.isSafeInteger(v))&&/^\d+$/.test(String(v));
const number=v=>v!==null&&v!==undefined&&String(v).trim()!==''&&Number.isFinite(Number(v));
const closeEnough=(s,a,b)=>Math.abs(a-b)<=Math.max(Number(s.filters?.stepSize||1e-6)*1e-6,Math.abs(a)*Number.EPSILON*8);
const ensure=(ok,msg)=>{if(!ok)throw Error('Nhận lệnh chờ · '+msg);};
const file=s=>join(s.dir,'futures-'+s.symbol+'-adopted-entries.json');
const fingerprint=s=>{ensure(typeof s.api?.key==='string'&&s.api.key.length,'chưa xác minh được tài khoản');return createHash('sha256').update(s.api.key).digest('hex');};
const exchangeTime=s=>s.api.exchangeNow?.()??null;
function isMissingArchivedOrder(error){
 return /^Binance GET \/fapi\/v1\/(?:order|algoOrder) HTTP 4\d\d \(code -2013\)/.test(String(error?.message));
}
// Binance can purge unfilled cancelled orders after three days. Two fresh
// matching FLAT views with no open regular or Algo orders end a watch only.
async function retirePurgedWatch(s,state,error,assertCurrent){
 if(!isMissingArchivedOrder(error)||!Number.isSafeInteger(state?.firstSeenAt)||
    (exchangeTime(s)||0)-state.firstSeenAt<=3*86400000+60000)throw error;
 const api=s.api;
 for(const o of state.orders){
  const algo=o.kind==='algo',key=algo?'algoId':'orderId';
  try{
   const row=await api.get(algo?'/fapi/v1/algoOrder':'/fapi/v1/order',{symbol:s.symbol,[key]:o.id});
   sameOrder(s,row,o);
   if(algo?!['CANCELED','CANCELLED','EXPIRED','REJECTED'].includes(row.algoStatus)||id(row.actualOrderId):
    !done.has(row.status)||!number(row.executedQty)||Number(row.executedQty)!==0)throw Error('Lệnh đã nhận còn khớp hoặc đang chờ Binance');
  }catch(e){if(!isMissingArchivedOrder(e))throw e;}
 }
 let a;
 for(let i=0;i<2;i++){
  a=await s.inspect();accountProof(s,a);
  const lists=await readLists(s);
  if(a.positionBTC!==0||a.openOrders!==0||a.openAlgos!==0||lists.some(r=>!Array.isArray(r)||r.length))throw error;
  guard(s,api,assertCurrent);
 }
 save(s,null);s.log?.('ADOPT_PENDING_DONE',s.symbol+' · Binance không còn lưu lệnh cũ; đã xác minh vị thế bằng 0 và sạch lệnh.');
 return {pending:false,watch:[],account:a};
}
function guard(s,api,assertCurrent){
 ensure(s.busy&&s.api===api&&api&&s.environment==='production'&&!s.connecting,'kết nối hoặc thao tác đã thay đổi');
 assertCurrent?.();
}
function save(s,state){
 if(!state){if(existsSync(file(s)))unlinkSync(file(s));s.adoptedEntries=null;return;}
 mkdirSync(s.dir,{recursive:true});const temp=file(s)+'.tmp';
 writeFileSync(temp,JSON.stringify(state),{mode:0o600,flush:true});renameSync(temp,file(s));s.adoptedEntries=state;
}
export function restoreAdoptedEntries(s){
 const path=file(s);if(!existsSync(path)){s.adoptedEntries=null;return;}
 const state=JSON.parse(readFileSync(path,'utf8'));
 ensure(state?.version===1&&state.symbol===s.symbol&&/^[0-9a-f]{64}$/.test(state.account)&&Array.isArray(state.orders)&&
  state.orders.length&&state.orders.every(o=>id(o.id)&&['regular','algo'].includes(o.kind)&&typeof o.clientId==='string'&&
   o.clientId.length&&['BUY','SELL'].includes(o.side)&&number(o.handled)&&o.handled>=0)&&
  number(state.net)&&(state.cursor===null||tradeId(state.cursor)),'hồ sơ lệnh đang theo dõi không hợp lệ');
 s.adoptedEntries=state;
}
export function adoptedEntrySummary(s){
 const state=s.adoptedEntries;
 return state?state.orders.filter(o=>!o.terminal).map(o=>({kind:o.kind,orderId:o.id,clientId:o.clientId,side:o.side,type:o.type,
  price:o.price,quantity:o.qty,executedQty:o.handled})):[];
}
function toWatch(orders){
 const proofs=new Map();
 for(const o of orders){
  if(o.kind==='algo')proofs.set('a'+o.id,{algoId:o.id,clientAlgoId:o.clientId,side:o.side});
  const orderId=o.kind==='regular'?o.id:o.childId,clientId=o.kind==='regular'?o.clientId:o.childClient;
  if(orderId&&clientId)proofs.set('r'+orderId,{orderId,clientId,side:o.side});
 }
 return [...proofs.values()];
}
export function currentWatchedEntries(s){
 const state=s.adoptedEntries;
 if(!state)return [];
 ensure(state.symbol===s.symbol&&state.account===fingerprint(s),'hồ sơ lệnh theo dõi thuộc tài khoản khác');
 return toWatch(state.orders);
}
function describe(s,row,kind){
 const algo=kind==='algo',rawId=algo?row?.algoId:row?.orderId,clientId=algo?row?.clientAlgoId:row?.clientOrderId;
 const type=algo?(row?.orderType||row?.type):row?.type;
 const qty=algo?row?.quantity:row?.origQty;
 ensure(row?.symbol===s.symbol&&row.positionSide==='BOTH'&&['BUY','SELL'].includes(row.side)&&id(rawId)&&
  typeof clientId==='string'&&clientId.length&&knownTypes.has(type)&&number(qty)&&Number(qty)>0&&
  no(row.reduceOnly)&&(row.closePosition==null||no(row.closePosition)),'không xác định được danh tính hoặc chiều lệnh vào');
 return {kind,id:String(rawId),clientId,side:row.side,type,qty:Number(qty),price:Number(row.price)||Number(row.triggerPrice)||null};
}
function readLists(s){
 return Promise.all([s.api.get('/fapi/v1/openOrders',{symbol:s.symbol}),s.api.get('/fapi/v1/openAlgoOrders',{symbol:s.symbol})]);
}
function candidates(s,lists){
 const all=[];
 for(const [i,rows] of lists.entries()){
  ensure(Array.isArray(rows),'danh sách lệnh Binance không đầy đủ');
  for(const row of rows){
   ensure(row?.symbol===s.symbol,'danh sách lệnh sai mã');
   if(yes(row.reduceOnly)||yes(row.closePosition))continue;
   if(!i&&s.pendingLimit&&String(row.orderId)===String(s.pendingLimit.orderId)&&row.clientOrderId===s.pendingLimit.clientId)continue;
   const order=describe(s,row,i?'algo':'regular');
   ensure(!all.some(o=>o.kind===order.kind&&o.id===order.id),'ID lệnh Binance trùng');
   all.push(order);
  }
 }
 return all;
}
function sameOrder(s,row,o){
 const d=describe(s,row,o.kind);
 ensure(d.id===o.id&&d.clientId===o.clientId&&d.side===o.side&&d.type===o.type,'lệnh trên Binance đã đổi danh tính');
 return d;
}
function regularProgress(s,row,o){
 const d=sameOrder(s,row,o);
 ensure((working.has(row.status)||done.has(row.status))&&number(row.executedQty)&&Number(row.executedQty)>=o.handled&&
  Number(row.executedQty)<=Number(row.origQty),'trạng thái hoặc lượng đã khớp chưa xác minh');
 return {...o,...d,executed:Number(row.executedQty),terminal:done.has(row.status)};
}
async function inspectOrder(s,o,lists){
 const algo=o.kind==='algo',idKey=algo?'algoId':'orderId';
 const rows=lists[algo?1:0];
 ensure(Array.isArray(rows),'thiếu danh sách lệnh');
 const listed=rows.find(r=>String(r[idKey])===o.id);
 let row=listed;
 if(!row)row=await s.api.get(algo?'/fapi/v1/algoOrder':'/fapi/v1/order',{symbol:s.symbol,[idKey]:o.id});
 if(!algo)return regularProgress(s,row,o);
 const d=sameOrder(s,row,o);
 ensure(algoWorking.has(row.algoStatus)||algoEnded.has(row.algoStatus),'Algo đang chuyển trạng thái');
 const childId=id(row.actualOrderId)?String(row.actualOrderId):null;
 ensure(!o.childId||childId===o.childId,'ID lệnh thực thi Algo đã thay đổi');
 if(!childId){
  const ended=algoEnded.has(row.algoStatus);
  ensure(!ended||['CANCELED','CANCELLED','EXPIRED','REJECTED'].includes(row.algoStatus),'chưa nhận được Order ID thực thi của Algo');
  return {...o,...d,executed:0,terminal:ended};
 }
 const child=lists[0].find(r=>String(r.orderId)===childId)||await s.api.get('/fapi/v1/order',{symbol:s.symbol,orderId:childId});
 const cd=describe(s,child,'regular');
 ensure(cd.id===childId&&cd.side===o.side&&(!o.childClient||o.childClient===cd.clientId),'lệnh thực thi khác Algo đã nhận');
 const progress=regularProgress(s,child,{...cd,handled:o.handled});
 return {...o,...d,childId,childClient:cd.clientId,executed:progress.executed,terminal:progress.terminal};
}
async function lastTrade(s){
 const a=await s.api.get('/fapi/v1/userTrades',{symbol:s.symbol,limit:1});
 ensure(Array.isArray(a)&&a.length<=1&&a.every(t=>t.symbol===s.symbol&&tradeId(t.id)),'thiếu mốc giao dịch Binance');
 return a.length?String(a[0].id):null;
}
function accountProof(s,a){
 ensure(a?.symbol===s.symbol&&a.positionSourcesAgree===true&&a.dualSidePosition===false&&
  number(a.positionBTC)&&a.accountPositionBTC===a.positionBTC,'vị thế từ hai nguồn Binance chưa khớp');
}
async function stableEnrollment(s,orders){
 for(let i=0;i<3;i++){
  const before=await lastTrade(s),lists=await readLists(s);
  const checked=[];
  for(const o of orders)checked.push(await inspectOrder(s,o,lists));
  const a=await s.inspect();accountProof(s,a);
  if(await lastTrade(s)===before)return {checked,account:a,cursor:before};
 }
 throw Error('Nhận lệnh chờ · có lượt khớp trong lúc nhận lệnh, đang đồng bộ');

}
export async function adoptPendingEntries(s,{account,assertCurrent,recordedOnly=false}={}){
 const api=s.api;guard(s,api,assertCurrent);
 const state=s.adoptedEntries;
 if(state)ensure(state.account===fingerprint(s),'hồ sơ lệnh chờ thuộc tài khoản Binance khác');
 const orders=recordedOnly?[]:candidates(s,await readLists(s));
 guard(s,api,assertCurrent);
 if(!orders.length&&!state)return {pending:false,watch:[],account};
 const merged=new Map((state?.orders||[]).map(o=>[o.kind+o.id,o]));
 for(const o of orders)if(!merged.has(o.kind+o.id))merged.set(o.kind+o.id,{...o,handled:0});
 const firstSeenAt=(!state||merged.size>state.orders.length)?exchangeTime(s):state.firstSeenAt;
 if(!state||merged.size>state.orders.length){
  save(s,{version:1,symbol:s.symbol,account:fingerprint(s),orders:[...merged.values()],discovery:true,firstSeenAt,
   net:account?.positionBTC||0,cursor:null,needsPosition:false});
 }
 let result;
 try{result=await stableEnrollment(s,[...merged.values()]);}
 catch(error){return retirePurgedWatch(s,s.adoptedEntries,error,assertCurrent);}
 guard(s,api,assertCurrent);
 const checked=result.checked.filter(o=>o.kind!=='regular'||!result.checked.some(a=>a.kind==='algo'&&a.childId===o.id));
 // Persist consent even if the next API operation fails while installing the STOP.
 // A partial fill with an open remainder keeps being polled after restart / OFF.
 let needsPosition=result.account.positionBTC!==0;
 const pending=checked.filter(o=>!o.terminal);
 if(!needsPosition&&checked.some(o=>o.executed>0)&&(!state||state.awaitingFlatProof||state.discovery)&&(!account||account.positionBTC===0)){
  // A LIMIT may have filled between the open-orders list and enrollment.
  // Two lagging FLAT account views alone cannot discard that execution.
  // Reconstruct the net from the first enrolled fill and all later trades.
  let first=null;
  for(const o of checked.filter(o=>o.executed>0)){
   const orderId=o.kind==='regular'?o.id:o.childId;
   const fills=await s.api.get('/fapi/v1/userTrades',{symbol:s.symbol,orderId,limit:1000});
   ensure(Array.isArray(fills)&&fills.length>0&&fills.length<1000&&fills.every(t=>t.symbol===s.symbol&&
    t.positionSide==='BOTH'&&t.side===o.side&&String(t.orderId)===orderId&&tradeId(t.id)&&
    number(t.qty)&&Number(t.qty)>0)&&closeEnough(s,fills.reduce((sum,t)=>sum+Number(t.qty),0),o.executed),
    'chưa xác nhận các lượt khớp trong lúc bật AUTO');
   for(const t of fills)if(first==null||BigInt(t.id)<first)first=BigInt(t.id);
  }
  const staged={version:1,symbol:s.symbol,account:fingerprint(s),orders:checked.map(o=>({...o,handled:0})),
   cursor:first===0n?null:String(first-1n),net:0,needsPosition:false,awaitingFlatProof:true,firstSeenAt};
  guard(s,api,assertCurrent);save(s,staged);
  const held=await auditChanges(s,staged,staged.orders);
  guard(s,api,assertCurrent);
  result.account=held.account;result.cursor=held.cursor;needsPosition=held.account.positionBTC!==0;
 }
 const watch=toWatch(checked);
 if(!pending.length&&!needsPosition){save(s,null);return {pending:false,watch,account:result.account};}
 const next={version:1,symbol:s.symbol,account:fingerprint(s),orders:checked.map(o=>({...o,handled:o.executed})),
  net:result.account.positionBTC,cursor:result.cursor,needsPosition,firstSeenAt};
 save(s,next);
 s.log?.('ADOPT_PENDING',s.symbol+' · Đã nhận '+pending.length+' lệnh vào đang chờ trên Binance.');
 return {pending:true,watch,account:result.account};
}

// Prove the observed executions and net signed position agree even when account
// snapshots lag FILLED, or the order was filled and manually closed offline.
async function auditChanges(s,state,checked){
 const latest=await lastTrade(s),a=await s.inspect();accountProof(s,a);
 let cursor=state.cursor,net=state.net;
 ensure(cursor==null||latest!=null&&BigInt(latest)>=BigInt(cursor),'lịch sử khớp Binance bị lùi');
 const deltas=new Map(),seen=new Map();
 for(const o of checked){
  const k=o.kind==='regular'?o.id:o.childId;
  if(k)deltas.set(k,{qty:o.executed-o.handled,side:o.side});
 }
 let hasUnrelatedOpening=false;
 while(cursor!==latest){
  const fromId=cursor==null?'0':String(BigInt(cursor)+1n);
  const rows=await s.api.get('/fapi/v1/userTrades',{symbol:s.symbol,fromId,limit:1000});
  ensure(Array.isArray(rows)&&rows.length&&rows.length<=1000,'chưa đọc đủ lịch sử khớp sau khi nhận lệnh');
  for(const t of rows){
   ensure(tradeId(t.id)&&(cursor===null||BigInt(t.id)>BigInt(cursor))&&BigInt(t.id)<=BigInt(latest)&&
    id(t.orderId)&&t.symbol===s.symbol&&t.positionSide==='BOTH'&&['BUY','SELL'].includes(t.side)&&
    number(t.qty)&&Number(t.qty)>0,'lịch sử giao dịch sai mã hoặc đang thay đổi');
   const qty=Number(t.qty),key=String(t.orderId),d=deltas.get(key),delta=t.side==='BUY'?qty:-qty;
   if(d){ensure(t.side===d.side,'lượt khớp sai chiều lệnh đã nhận');seen.set(key,(seen.get(key)||0)+qty);}
   else if(net===0||Math.sign(net)===Math.sign(delta)||qty>Math.abs(net)&&!closeEnough(s,qty,Math.abs(net)))
    hasUnrelatedOpening=true;
   net+=delta;if(closeEnough(s,net,0)){net=0;hasUnrelatedOpening=false;}
   cursor=String(t.id);if(cursor===latest)break;
  }
 }
 ensure(await lastTrade(s)===latest&&closeEnough(s,net,a.positionBTC)&&
  [...deltas].every(([k,d])=>closeEnough(s,seen.get(k)||0,d.qty)),'vị thế và các lượt khớp của lệnh đang chờ chưa đồng bộ');
 ensure(!hasUnrelatedOpening||a.positionBTC===0,'có vị thế mở thêm ngoài các lệnh đã nhận; cần xác nhận nhận vị thế hiện tại');
 return {account:a,cursor};
}
export async function maintainAdoptedEntries(s,{onPosition,assertCurrent}={}){
 const state=s.adoptedEntries;if(!state)return {pending:false,watch:[]};
 const api=s.api;guard(s,api,assertCurrent);ensure(state.account===fingerprint(s),'hồ sơ lệnh chờ thuộc tài khoản Binance khác');
 if(state.discovery){
  const enrolled=await adoptPendingEntries(s,{account:await s.inspect(),assertCurrent,recordedOnly:true});
  if(!enrolled.pending)return enrolled;
  return maintainAdoptedEntries(s,{onPosition,assertCurrent});
 }
 const lists=await readLists(s),checked=[];
 try{for(const o of state.orders)checked.push(o.terminal?o:await inspectOrder(s,o,lists));}
 catch(error){return retirePurgedWatch(s,state,error,assertCurrent);}
 const progressed=checked.some(o=>o.executed!==o.handled);
 const watch=toWatch(checked),workingOrders=checked.filter(o=>!o.terminal);
 const changed=checked.some((o,i)=>o.terminal!==state.orders[i].terminal||o.childId!==state.orders[i].childId);
 if(!state.needsPosition&&!progressed&&!changed&&workingOrders.length)return {pending:true,watch};
 const {account,cursor}=await auditChanges(s,state,checked);
 guard(s,api,assertCurrent);
 if(account.positionBTC!==0&&(state.needsPosition||progressed)){
  ensure(typeof onPosition==='function','thiếu trình quản lý vị thế');
  await onPosition({account,watch,assertCurrent,allowRebase:progressed});
  guard(s,api,assertCurrent);
 }
 if(workingOrders.length){
  save(s,{...state,orders:checked.map(o=>({...o,handled:o.executed})),cursor,net:account.positionBTC,needsPosition:false,awaitingFlatProof:false});
 }else{
  save(s,null);s.log?.('ADOPT_PENDING_DONE',s.symbol+' · Đã đối chiếu kết quả tất cả lệnh vào đã nhận.');
 }
 return {pending:workingOrders.length>0,watch,account};
}
