// Reconcile the close side of an OCC reversal without replaying an order.
// Exchange execution and REST position/order snapshots need not settle together.
import {existsSync,readFileSync} from 'node:fs';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';
import {recordedProtectionLeg,matchesManagedStop} from './futures-managed-stop.mjs';

const ACTIVE=new Set(['NEW','ACCEPTED','PENDING_NEW']);
const TERMINAL=new Set(['CANCELED','EXPIRED','REJECTED','FINISHED']);
const PHASES=new Set(['REVERSE_CLOSE_SENDING','REVERSE_CLOSE_FILLED','REVERSE_ALGO_CLEARING','REVERSE_CLEAN_CONFIRMED']);
const CLIENT=/^OCC(?:BTC|M)-[a-f0-9]{14}$/;
const ATTEMPTS=8,WAIT_MS=250;
const yes=value=>value===true||value==='true';
const same=(a,b)=>a!=null&&b!=null&&String(a)===String(b);
function number(value,label){
 if(!['string','number'].includes(typeof value)||String(value).trim()===''||!Number.isFinite(Number(value)))
  throw Error('Không xác minh được '+label);
 return Number(value);
}
export const readReversalIntent=s=>existsSync(s.intentPath)?JSON.parse(readFileSync(s.intentPath,'utf8')):null;
export const isReversalIntent=intent=>PHASES.has(intent?.phase);

export function reversalProtection(s,managed=s.activeProtection||s.previousProtection){
 return protectionRecord(s,new ProtectionCheckpoint(s.protectionPath).load(),managed);
}
function protectionRecord(s,saved,managed=saved){
 const entry=saved?.entry;
 if(saved?.phase!=='PROTECTED'||saved.inFlight||saved.halted||!managed?.entry||
    !entry||entry.symbol!==s.symbol||!['LONG','SHORT'].includes(entry.side)||
    !CLIENT.test(entry.clientPrefix||'')||!(number(entry.qty,'khối lượng OCC')>0)||
    !same(managed.entry.orderId,entry.orderId)||managed.entry.clientPrefix!==entry.clientPrefix||
    managed.entry.symbol!==s.symbol||managed.entry.side!==entry.side||
    !saved.stop||!Array.isArray(saved.tps)||!Array.isArray(managed.tps))
  throw Error('Checkpoint đảo chiều OCC chưa xác minh; không hủy SL/TP');
 const expected=new Map(),roles=new Set();
 for(const item of [saved.stop,...saved.tps]){
  if(!recordedProtectionLeg(entry,item)||roles.has(item.role)||expected.has(String(item.id)))
   throw Error('ID SL/TP không khớp checkpoint OCC');
  roles.add(item.role);expected.set(String(item.id),item);
 }
 if(saved.stop.role!=='SL'||managed.tps.length!==saved.tps.length||
    [managed.stop,...managed.tps].some(item=>!item||
     expected.get(String(item.id))?.clientId!==item.clientId||expected.get(String(item.id))?.role!==item.role))
  throw Error('Checkpoint SL/TP trên đĩa khác vị thế OCC đang quản lý');
 return {saved,entry,expected,closeSide:entry.side==='LONG'?'SELL':'BUY'};
}
function assertAlgo(s,owned,algo,{terminal=false,allowTriggering=false}={}){
 const item=owned.expected.get(String(algo?.algoId)),stop=item?.role==='SL';
 if(!item||algo.symbol!==s.symbol||algo.clientAlgoId!==item.clientId||
    algo.positionSide!=='BOTH'||algo.side!==owned.closeSide||
    (stop?!matchesManagedStop(algo,item):
     ((algo.orderType||algo.type)!=='TAKE_PROFIT_MARKET'||!yes(algo.reduceOnly)))||
    (!(terminal?TERMINAL:ACTIVE).has(algo.algoStatus)&&
     !(allowTriggering&&['TRIGGERING','TRIGGERED'].includes(algo.algoStatus))))
  throw Error('SL/TP ngoài OCC hoặc khác ID/trạng thái đã xác minh; không tự hủy');
 return algo;
}
export function verifyTerminalProtectionLeg(s,owned,algo,id){
 if(!same(algo?.algoId,id))throw Error('Binance trả sai ID SL/TP cần đối soát');
 return assertAlgo(s,owned,algo,{terminal:true});
}
export function verifyReversalAlgos(s,owned,rows,options){
 if(!Array.isArray(rows))throw Error('Không đọc được SL/TP '+s.symbol);
 const seen=new Set();
 for(const algo of rows){
  assertAlgo(s,owned,algo,options);
  if(seen.has(String(algo.algoId)))throw Error('Trùng ID SL/TP Binance');
  seen.add(String(algo.algoId));
 }
 return rows.map(row=>({...row}));
}
function bindIntent(s,owned,intent){
 if(!isReversalIntent(intent)||!CLIENT.test(intent.closeId||'')||intent.closeId===owned.entry.clientPrefix||
    intent.oldClientId!==owned.entry.clientPrefix||
    (intent.symbol!=null&&intent.symbol!==s.symbol)||
    (intent.oldEntryId!=null&&!same(intent.oldEntryId,owned.entry.orderId))||
    (intent.oldEntryId==null&&intent.phase!=='REVERSE_ALGO_CLEARING')||
    (intent.fromSide!=null&&intent.fromSide!==owned.entry.side)||
    (intent.targetSide!=null&&intent.targetSide!==(owned.entry.side==='LONG'?'SHORT':'LONG')))
  throw Error('Intent đảo chiều không khớp lệnh OCC; không hủy SL/TP');
 if(intent.qty!=null){
  const qty=number(intent.qty,'khối lượng đóng OCC');
  if(qty<=0||qty>Number(owned.entry.qty)+1e-9)throw Error('Khối lượng đóng khác checkpoint OCC');
 }
 if(intent.removingAlgoId!=null&&!owned.expected.has(String(intent.removingAlgoId)))
  throw Error('ID đang hủy không thuộc SL/TP OCC');
 if(intent.cancelledAlgoIds!=null&&(!Array.isArray(intent.cancelledAlgoIds)||
    intent.cancelledAlgoIds.some(id=>!owned.expected.has(String(id)))))
  throw Error('ID đã hủy không thuộc SL/TP OCC');
}
async function fetchView(s){
 const [risk,account,orders,algos]=await Promise.all([
  s.api.get('/fapi/v3/positionRisk',{symbol:s.symbol}),s.api.get('/fapi/v2/account'),
  s.api.get('/fapi/v1/openOrders',{symbol:s.symbol}),s.api.get('/fapi/v1/openAlgoOrders',{symbol:s.symbol})
 ]);
 return {risk,account,orders,algos};
}
function positionView(s,owned,raw){
 if(!Array.isArray(raw.risk)||raw.risk.some(row=>row?.symbol!==s.symbol||row.positionSide!=='BOTH')||raw.risk.length>1)
  throw Error('Không xác minh được vị thế One-way '+s.symbol);
 if(!Array.isArray(raw.account?.positions))throw Error('Tài khoản thiếu vị thế '+s.symbol+' để đối soát');
 const accountRows=raw.account.positions.filter(row=>row?.symbol===s.symbol);
 if(accountRows.length!==1||accountRows[0].positionSide!=='BOTH')
  throw Error('Tài khoản không xác nhận vị thế One-way '+s.symbol);
 const riskQty=raw.risk.length?number(raw.risk[0].positionAmt,'positionRisk '+s.symbol):0;
 const accountQty=number(accountRows[0].positionAmt,'vị thế tài khoản '+s.symbol);
 if(!Array.isArray(raw.orders)||raw.orders.some(row=>row?.symbol!==s.symbol))
  throw Error('Không xác minh được lệnh thường '+s.symbol);
 // A changed side or larger position can be a new/manual trade, not stale
 // evidence of the old close. Never remove its protection speculatively.
 for(const qty of [riskQty,accountQty])if(qty!==0&&
   (Math.sign(qty)!==(owned.entry.side==='LONG'?1:-1)||Math.abs(qty)>Number(owned.entry.qty)+1e-9))
  throw Error('Vị thế '+s.symbol+' đã thay đổi ngoài lệnh đảo OCC');
 return {...raw,riskQty,accountQty,algos:verifyReversalAlgos(s,owned,raw.algos)};
}
async function waitFlat(s,owned,{absentIds=[],clean=false,confirmations=2}={}){
 let stable=0,last='';
 for(let attempt=0;attempt<ATTEMPTS;attempt++){
  let raw;
  try{raw=await fetchView(s);}
  catch(e){last=e.message;stable=0;}
  if(raw){
   const view=positionView(s,owned,raw);
   if(view.orders.length)throw Error(s.symbol+' còn lệnh thường; không hủy SL/TP');
   const ready=view.riskQty===0&&view.accountQty===0&&
    !view.algos.some(row=>absentIds.some(id=>same(row.algoId,id)))&&(!clean||view.algos.length===0);
   stable=ready?stable+1:0;
   if(stable>=confirmations)return view;
   last='positionRisk='+view.riskQty+', account='+view.accountQty+', SL/TP='+view.algos.length;
  }
  // Fresh agreeing snapshots need no fixed sleep; wait only while unsettled.
  if(attempt+1<ATTEMPTS&&!stable){
   s.log('REVERSE_SETTLEMENT_WAIT','Chờ Binance đồng bộ '+s.symbol+' ('+(attempt+1)+'/'+ATTEMPTS+'): '+last);
   await s.reverseSettleWait(WAIT_MS);
  }
 }
 throw Error('Binance chưa xác nhận '+s.symbol+' FLAT/SL-TP đồng bộ sau '+ATTEMPTS+' lần đọc: '+last);
}
async function queryPendingCancel(s,owned,id){
 const row=await s.api.get('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:id});
 if(!same(row?.algoId,id))throw Error('Binance trả sai ID SL/TP đang đối soát');
 if(TERMINAL.has(row.algoStatus))return assertAlgo(s,owned,row,{terminal:true});
 return assertAlgo(s,owned,row);
}
async function verifyClose(s,owned,intent){
 const close=await s.api.get('/fapi/v1/order',{symbol:s.symbol,origClientOrderId:intent.closeId});
 if(close?.symbol!==s.symbol||close.clientOrderId!==intent.closeId||close.positionSide!=='BOTH'||
    close.side!==owned.closeSide||close.type!=='MARKET'||!yes(close.reduceOnly)||close.status!=='FILLED'||
    !close.orderId||(intent.closeOrderId!=null&&!same(close.orderId,intent.closeOrderId)))
  throw Error('Chưa xác minh được đúng lệnh MARKET đóng OCC đã khớp');
 const qty=number(close.executedQty,'khối lượng đóng đã khớp'),orig=number(close.origQty,'khối lượng lệnh đóng');
 if(qty<=0||Math.abs(qty-orig)>1e-9||qty>Number(owned.entry.qty)+1e-9||
    (intent.qty!=null&&Math.abs(qty-Number(intent.qty))>1e-9))
  throw Error('Khối lượng lệnh đóng không khớp intent OCC');
 return {...intent,oldEntryId:String(owned.entry.orderId),qty,closeOrderId:String(close.orderId)};
}

// The caller owns the service busy lock. No close/entry POST is ever issued here.
// A failed DELETE is read back; it is never repeated inside this operation.
export async function finishReversalClose(s,managed,intent,{recovering=false}={}){
 const checkpoint=new ProtectionCheckpoint(s.protectionPath).load();
 // Durable completion marker bridges the two local file writes. With IDLE
 // already persisted, recovery can only re-verify cleanliness, never DELETE.
 const finalizing=intent?.phase==='REVERSE_CLEAN_CONFIRMED';
 const owned=finalizing&&checkpoint?.phase==='IDLE'?
  protectionRecord(s,intent.closedProtection):reversalProtection(s,managed);
 bindIntent(s,owned,intent);
 if(recovering)intent=await verifyClose(s,owned,intent);
 if(finalizing)return finalizeClose(s,owned,intent);
 const cancelled=new Set((intent.cancelledAlgoIds||[]).map(String));
 let view=await waitFlat(s,owned,{absentIds:[...cancelled]});
 if(intent.removingAlgoId!=null){
  // An explicit recovery can cancel an exact, freshly verified active order.
  // A terminal predecessor must first disappear from signed open-order reads.
  const prior=await queryPendingCancel(s,owned,intent.removingAlgoId);
  if(TERMINAL.has(prior.algoStatus)){
   cancelled.add(String(intent.removingAlgoId));
   view=await waitFlat(s,owned,{absentIds:[...cancelled]});
  }
  else{
   // The individual query yielded after the initial FLAT barrier. A manual
   // position may have appeared meanwhile; do not reuse that earlier view.
   view=await waitFlat(s,owned,{confirmations:1,absentIds:[...cancelled]});
   if(!view.algos.some(row=>same(row.algoId,prior.algoId)))
    throw Error('Trạng thái SL/TP đang hủy chưa đồng bộ; giữ khóa đối soát');
  }
 }
 // Snapshot IDs, then re-read ownership and FLAT before every cancellation.
 let first=true;
 for(const item of view.algos){
  const current=first?view:await waitFlat(s,owned,{confirmations:1,absentIds:[...cancelled]});
  first=false;
  if(!current.algos.some(row=>same(row.algoId,item.algoId)))continue;
  intent={...intent,phase:'REVERSE_ALGO_CLEARING',removingAlgoId:String(item.algoId),at:Date.now()};
  s.saveIntent(intent);
  let cancelError=null;
  try{await s.api.del('/fapi/v1/algoOrder',{symbol:s.symbol,algoId:item.algoId});}
  catch(e){cancelError=e;}
  if(cancelError){
   const result=await queryPendingCancel(s,owned,item.algoId);
   if(!TERMINAL.has(result.algoStatus))throw cancelError;
   await waitFlat(s,owned,{absentIds:[...cancelled,String(item.algoId)]});
  }
  cancelled.add(String(item.algoId));
  s.log('REVERSE_ALGO_CANCELLED','Binance đã nhận hủy SL/TP OCC #'+item.algoId+' của '+s.symbol+'; đang đối soát danh sách.');
  intent={...intent,phase:'REVERSE_CLOSE_FILLED',removingAlgoId:null,cancelledAlgoIds:[...cancelled],at:Date.now()};
  s.saveIntent(intent);
 }
 return finalizeClose(s,owned,intent);
}
async function finalizeClose(s,owned,intent){
 await waitFlat(s,owned,{clean:true});
 const clean=await s.inspect();
 if(clean.positionBTC!==0||clean.accountPositionBTC!==0||clean.positionSourcesAgree!==true||
    clean.openOrders!==0||clean.openAlgos!==0)
  throw Error('Binance chưa xác nhận '+s.symbol+' sạch sau hủy SL/TP');
 s.saveIntent({...intent,phase:'REVERSE_CLEAN_CONFIRMED',closedProtection:owned.saved,at:Date.now()});
 new ProtectionCheckpoint(s.protectionPath).save({phase:'IDLE',entry:null,stop:null,tps:[],inFlight:null,halted:false});
 s.saveIntent({phase:'CLEARED',at:Date.now()});
 s.activeProtection=null;s.previousProtection=null;s.observeExistingOnly=false;
 s.log('REVERSE_FLAT','Đã đóng vị thế '+s.symbol+', hủy SL/TP OCC và xác nhận Binance FLAT');
 return clean;
}
