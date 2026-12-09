// Transfer only exchange-side closing orders captured by explicit, symbol-scoped AUTO consent.
import {readFileSync,writeFileSync,renameSync,existsSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {definitiveRejection} from './futures-protection-orchestrator.mjs';

const algoPath='/fapi/v1/algoOrder',orderPath='/fapi/v1/order';
const active=new Set(['NEW','ACCEPTED','PENDING_NEW','PARTIALLY_FILLED']);
const terminal=new Set(['CANCELED','CANCELLED','REJECTED','EXPIRED','EXPIRED_IN_MATCH','FINISHED','FILLED']);
const yes=x=>x===true||typeof x==='string'&&x.toLowerCase()==='true';
const same=(a,b)=>String(a)===String(b);
function requireThat(ok,why){if(!ok)throw Error('Tiếp quản SL/TP: '+why);}
function exact(row,ref){return row.kind===ref.kind&&row.id===ref.id&&row.clientId===ref.clientId&&row.side===ref.side;}
function getRow(row,kind,symbol){
 requireThat(row?.symbol===symbol&&row.positionSide==='BOTH','danh sách lệnh sai mã hoặc chế độ vị thế');
 const algo=kind==='algo',id=algo?row.algoId:row.orderId,clientId=algo?row.clientAlgoId:row.clientOrderId;
 requireThat((typeof id==='string'||Number.isSafeInteger(id))&&/^[1-9]\d*$/.test(String(id))&&
  typeof clientId==='string'&&clientId.length>0&&['SELL','BUY'].includes(row.side),'thiếu ID hoặc chiều lệnh Binance');
 return {kind,id:String(id),clientId,symbol,side:row.side,type:row.orderType||row.type,status:algo?row.algoStatus:row.status,
  closePosition:yes(row.closePosition),reduceOnly:yes(row.reduceOnly),workingType:row.workingType,
  priceProtect:yes(row.priceProtect),child:row.actualOrderId!=null?String(row.actualOrderId):null,
  trigger:Number(row.triggerPrice??row.stopPrice??0),qty:Number(row.quantity??row.origQty??0)};
}
const exitsOnly=r=>r.reduceOnly||r.closePosition;
async function inventory(s){
 const symbol=s.symbol;
 const [regular,algos]=await Promise.all([s.api.get('/fapi/v1/openOrders',{symbol}),s.api.get('/fapi/v1/openAlgoOrders',{symbol})]);
 requireThat(Array.isArray(regular)&&Array.isArray(algos),'Binance chưa trả đủ hai danh sách lệnh');
 const rows=[...regular.map(r=>getRow(r,'regular',symbol)),...algos.map(r=>getRow(r,'algo',symbol))];
 requireThat(new Set(rows.map(r=>r.kind+r.id)).size===rows.length,'ID trên danh sách lệnh bị trùng');
 return rows;
}
function matches(row,p){
 return row.kind==='algo'&&active.has(row.status)&&row.symbol===p.symbol&&row.type===p.type&&row.side===p.side&&
  row.workingType===p.workingType&&!row.priceProtect&&row.trigger===Number(p.triggerPrice)&&
  (yes(p.closePosition)?row.closePosition:!row.closePosition&&row.reduceOnly&&row.qty===Number(p.quantity));
}
async function readExact(s,ref){
 const kind=ref.kind,byNumber=ref.id!=null;
 const p=kind==='algo'?(byNumber?{algoId:ref.id}:{clientAlgoId:ref.clientId}):
  (byNumber?{orderId:ref.id}:{origClientOrderId:ref.clientId});
 const row=getRow(await s.api.get(kind==='algo'?algoPath:orderPath,{symbol:s.symbol,...p}),kind,s.symbol);
 requireThat(row.clientId===ref.clientId&&(!byNumber||row.id===ref.id)&&row.side===ref.side,'ID lệnh thay đổi trên Binance');
 return row;
}
async function childFinished(s,row){
 if(row.kind!=='algo'||!['TRIGGERED','FINISHED'].includes(row.status)||!row.child||row.child==='0')return false;
 const o=await s.api.get(orderPath,{symbol:s.symbol,orderId:row.child});
 return o?.symbol===s.symbol&&String(o.orderId)===row.child&&o.side===row.side&&o.positionSide==='BOTH'&&terminal.has(o.status);
}
function normalized(role,row,entry){
 return {role,id:row.id,clientId:row.clientId,type:row.type,triggerPrice:row.trigger,qty:role==='SL'?null:row.qty,
  ...(row.clientId===(entry.algoPrefix||entry.clientPrefix)+'-'+role?{}:{adopted:true})};
}
const closingSide=entry=>entry.side==='LONG'?'SELL':'BUY';
const isConflict=e=>/Binance POST \/fapi\/v1\/algoOrder HTTP 4\d\d \(code -(?:4130|2022)\)/.test(e.message);
function reached(error,role,request){
 if(/\(code -2021\)/.test(error.message)){
  error.code='OCC_ADOPT_TRIGGER_REACHED';error.role=role==='GUARD'?'SL':role;error.request=request;
 }
 return error;
}
function ctx(s,input,save,verify){
 const api=s.api;requireThat(api&&typeof save==='function'&&typeof verify==='function','thiếu kết nối hoặc hồ sơ tiếp quản');
 const x=structuredClone(input||{});
 const persist=()=>save(structuredClone(x));
 const recheck=async()=>{requireThat(s.api===api,'kết nối đã đổi');await verify();requireThat(s.api===api,'kết nối đã đổi');};
 return {s,x,persist,recheck};
}
async function clearPending(c,rows){
 const {s,x,persist}=c,p=x.pending;if(!p)return;
 const ref=p.ref;
 const listed=rows.find(r=>r.kind===ref.kind&&r.clientId===ref.clientId);
 if(p.op==='create'){
  if(!listed){
   const row=await readExact(s,ref);
   if(terminal.has(row.status)||row.status==='TRIGGERED'){
    if(row.child&&row.child!=='0'&&['TRIGGERED','FINISHED'].includes(row.status))
     requireThat(await childFinished(s,row),'chờ Binance xác nhận lệnh con đã kết thúc');
    // Retain the confirmed ID even when the protective order triggered while offline.
    x.created[p.role]=row;x.pending=null;await persist();
    requireThat(!['FINISHED','TRIGGERED','FILLED'].includes(row.status),'lệnh vừa khớp trong lúc tiếp quản; đợi đối chiếu vị thế');
    return;
   }
   throw Error('Chờ Binance đồng bộ SL/TP '+p.role+' đã gửi');
  }
  requireThat((!ref.id||listed.id===ref.id)&&matches(listed,p.request),'lệnh đã gửi khác hồ sơ tiếp quản');
  x.created[p.role]=listed;x.pending=null;await persist();return;
 }
 if(!listed){
  // A disappearing order can have triggered a MARKET child. A positive terminal
  // readback (or repeated FLAT proof at the end of orphan cleanup) gates completion.
  let row;
  try{row=await readExact(s,ref);}
  catch(e){
   // A very old canceled order may be outside Binance's readback window.
   // Its DELETE cannot add exposure. Require a fresh FLAT proof and absence
   // on both signed open-order lists before retiring this canceled-order record.
   if(!c.flat||!/Binance GET \/fapi\/v1\/(?:algoOrder|order) HTTP 4\d\d \(code -2013\)/.test(e.message))throw e;
   await c.recheck();
   requireThat(!(await inventory(s)).some(r=>exact(r,ref)),'lệnh cần dọn xuất hiện lại');
  }
  if(row){
   const hasChild=row.child&&row.child!=='0'&&['TRIGGERED','FINISHED'].includes(row.status);
   requireThat(hasChild?await childFinished(s,row):terminal.has(row.status),'Binance chưa xác nhận hủy xong lệnh '+ref.id);
  }
  x.pending=null;await persist();return;
 }
 requireThat(exact(listed,ref)&&active.has(listed.status)&&exitsOnly(listed),'lệnh đang hủy đã đổi');
 const exactRow=await readExact(s,ref);
 requireThat(exact(exactRow,listed)&&active.has(exactRow.status)&&exitsOnly(exactRow),'chờ xác nhận trạng thái lệnh thoát');
 if(p.seenAfter==null){p.seenAfter=s.api.exchangeNow();await persist();throw Error('Đợi yêu cầu hủy trước hết hạn');}
 requireThat(s.api.exchangeNow()-p.seenAfter>15000,'đợi Binance xác nhận yêu cầu hủy trước');
 await cancel(c,listed,p.cover);
}
async function cancel(c,ref,cover=null){
 const {s,x,persist,recheck}=c;
 await recheck();
 const exactRow=await readExact(s,ref);
 requireThat(exact(exactRow,ref)&&active.has(exactRow.status)&&exitsOnly(exactRow),'lệnh thoát thay đổi trước khi hủy');
 if(cover&&!c.flat){
  // Confirm the replacement STOP directly before removing an old exit. A
  // manual cancellation during the earlier inventory must not leave it exposed.
  const stop=await readExact(s,cover);
  requireThat(exact(stop,cover)&&active.has(stop.status)&&stop.type==='STOP_MARKET'&&stop.trigger===cover.trigger&&
   stop.workingType===cover.workingType&&stop.priceProtect===cover.priceProtect&&
   stop.closePosition===cover.closePosition&&stop.reduceOnly===cover.reduceOnly&&stop.qty===cover.qty,
   'SL thay thế không còn hiệu lực trước khi hủy lệnh cũ');
 }
 x.pending={op:'cancel',ref,cover,seenAfter:null};await persist();
 try{
  if(ref.kind==='algo')await s.api.del(algoPath,{symbol:s.symbol,algoId:ref.id});
  else await s.api.cancelAdoptedExit({symbol:s.symbol,id:ref.id,clientId:ref.clientId,side:ref.side});
 }finally{x.pending.seenAfter=s.api.exchangeNow();await persist();}
}
async function submit(c,role,request){
 const {s,x,persist,recheck}=c;
 // A disappearing conditional may have triggered a still-working MARKET child.
 // Resolve every former order with this target before submitting a replacement.
 const prior=[...x.captured,...Object.values(x.created)].filter(row=>row.kind==='algo'&&
  (row.clientId===request.clientAlgoId||matches(row,request)));
 for(const old of new Map(prior.map(row=>[row.id,row])).values()){
  const row=await readExact(s,old);
  requireThat(['CANCELED','CANCELLED','EXPIRED','REJECTED'].includes(row.status)&&(!row.child||row.child==='0'),
   'lệnh '+role+' cũ đang kích hoạt hoặc đã khớp; chờ đối chiếu vị thế');
 }
 await recheck();
 const ref={kind:'algo',clientId:request.clientAlgoId,side:request.side};
 x.pending={op:'create',role,ref,request};await persist();
 try{
  const ack=await s.api.post(algoPath,request);
  requireThat(ack?.clientAlgoId===ref.clientId&&/^[1-9]\d*$/.test(String(ack.algoId)),'chưa xác minh ID lệnh mới');
  ref.id=String(ack.algoId);await persist();
 }catch(e){
  if(definitiveRejection(e)){x.pending=null;await persist();}
  throw reached(e,role,request);
 }
}
function authorized(x,row){
 return x.captured.some(ref=>exact(row,ref))||Object.values(x.created).some(ref=>exact(row,ref));
}
function assign(rows,requests){
 const assigned=new Map(),used=new Set();
 for(const [role,p] of requests){
  const choices=rows.filter(row=>!used.has(row.id)&&matches(row,p));
  // Prefer our own confirmed submission when an external order also matches.
  const row=choices.find(r=>r.clientId===p.clientAlgoId)||choices[0];
  if(row){assigned.set(role,row);used.add(row.id);}
 }
 return assigned;
}
function assertPlan(s,entry,plan){
 requireThat(entry?.symbol===s.symbol&&['LONG','SHORT'].includes(entry.side)&&Number(entry.qty)>0&&
  /^OCC(?:M|BTC)-[A-Za-z0-9_-]+$/.test(entry.algoPrefix||entry.clientPrefix),'danh tính vị thế sai');
 const prefix=entry.algoPrefix||entry.clientPrefix;
 requireThat(plan?.stop&&Array.isArray(plan.tps)&&plan.tps.length>=1&&plan.tps.length<=3,'kế hoạch bảo vệ không hợp lệ');
 const targets=plan.tps.map(p=>[p?.clientAlgoId?.slice(prefix.length+1),p]);
 requireThat(targets.every(([role],i)=>/^TP[1-3]$/.test(role)&&(i===0||role>targets[i-1][0]))&&
  Math.abs(targets.reduce((sum,[,p])=>sum+Number(p.quantity),0)-entry.qty)<=Number.EPSILON*entry.qty*4,
  'các mức TP phải đúng thứ tự và phủ đủ phần vị thế còn lại');
 const requests=[['SL',plan.stop],...targets];
 for(const [role,p] of requests)requireThat(p.symbol===s.symbol&&p.positionSide==='BOTH'&&p.side===closingSide(entry)&&
  p.algoType==='CONDITIONAL'&&p.workingType==='CONTRACT_PRICE'&&Number(p.triggerPrice)>0&&p.clientAlgoId===prefix+'-'+role&&
  (role==='SL'?p.type==='STOP_MARKET'&&yes(p.closePosition):p.type==='TAKE_PROFIT_MARKET'&&yes(p.reduceOnly)&&Number(p.quantity)>0),
  'tham số SL/TP khác mã hoặc chiều vị thế');
 return requests;
}
export async function syncAdoptedExits(s,{entry,plan,state,save,verifyPosition}){
 const requests=assertPlan(s,entry,plan),c=ctx(s,state,save,verifyPosition),{x,persist}=c;
 await c.recheck();
 if(!x.version){
  const rows=await inventory(s);await c.recheck();
  Object.assign(x,{version:1,symbol:s.symbol,prefix:entry.clientPrefix,side:entry.side,qty:entry.qty,created:{},pending:null,
   captured:rows.filter(exitsOnly),bridge:false,reservedFor:null});
  await persist();
 }
 requireThat(x.version===1&&x.symbol===s.symbol&&x.prefix===entry.clientPrefix&&x.side===entry.side&&
  Number(x.qty)===Number(entry.qty)&&Array.isArray(x.captured),'hồ sơ chuyển giao khác vị thế');
 const budget=30+3*x.captured.length;
 for(let cycle=0;cycle<budget;cycle++){
  const rows=(await inventory(s)).filter(exitsOnly);
  if(x.pending){await clearPending(c,rows);continue;}
  requireThat(rows.every(r=>authorized(x,r)),'xuất hiện lệnh thoát mới ngoài danh sách đã nhận');
  requireThat(rows.every(r=>active.has(r.status)),'lệnh thoát đang kích hoạt; chờ khớp thực tế');
  const held=assign(rows,requests);
  const obsolete=rows.filter(r=>![...held.values()].some(keep=>exact(r,keep)));
  const guard=rows.find(r=>x.created.GUARD&&exact(r,x.created.GUARD));
  const missing=requests.find(([role])=>!held.has(role));
  if(!missing){
   if(!obsolete.length){
    await c.recheck();
    return {stop:normalized('SL',held.get('SL'),entry),tps:requests.slice(1).map(([role])=>normalized(role,held.get(role),entry))};
   }
   await cancel(c,obsolete[0],held.get('SL'));continue;
  }
  const [role,p]=missing;
  if(role==='SL'&&x.bridge){
   if(!guard){
    const bridge={...p,reduceOnly:'true',quantity:String(entry.qty),clientAlgoId:(entry.algoPrefix||entry.clientPrefix)+'-GSL'};
    delete bridge.closePosition;
    await submit(c,'GUARD',bridge);continue;
   }
   const conflict=obsolete.find(r=>r.closePosition&&r.kind==='algo'&&r.side===p.side);
   if(conflict){await cancel(c,conflict,guard);continue;}
  }
  if(x.reservedFor===role&&held.has('SL')){
   // Binance sometimes reserves reduce-only quantity for an existing LIMIT TP.
   // Free only a captured obsolete take profit, with the planned stop already verified.
   const old=obsolete.find(r=>r.kind==='regular'?r.type==='LIMIT'||r.type?.includes('TAKE_PROFIT'):r.type?.includes('TAKE_PROFIT'));
   if(old){await cancel(c,old,held.get('SL'));x.reservedFor=null;await persist();continue;}
  }
  try{await submit(c,role,p);}
  catch(e){
   if(!isConflict(e))throw e;
   if(role==='SL'&&!x.bridge&&obsolete.some(r=>r.closePosition&&r.kind==='algo'&&r.side===p.side)){
    x.bridge=true;await persist();continue;
   }
   if(role!=='SL'&&x.reservedFor!==role&&obsolete.some(r=>r.type==='LIMIT'||r.type?.includes('TAKE_PROFIT'))){
    x.reservedFor=role;await persist();continue;
   }
   throw e;
  }
 }
 throw Error('Danh sách SL/TP còn đang thay đổi; chờ lần đối soát tiếp theo');
}

export async function cleanupAdoptedExits(s,{entry,state,save,verifyFlat}){
 if(!state?.version)return;
 requireThat(state.symbol===s.symbol&&state.prefix===entry.clientPrefix,'hồ sơ dọn SL/TP khác vị thế');
 const c=ctx(s,state,save,verifyFlat),{x}=c;c.flat=true;
 for(let i=0;i<24+3*x.captured.length;i++){
  await c.recheck();
  const rows=await inventory(s);
  if(x.pending){await clearPending(c,rows);continue;}
  const exit=rows.find(r=>authorized(x,r));
  if(!exit){await c.recheck();return;}
  requireThat(exitsOnly(exit),'lệnh đã mất thuộc tính chỉ giảm vị thế');
  await cancel(c,exit);
 }
 throw Error('Chờ Binance hoàn tất dọn SL/TP đã tiếp quản');
}

// No position or entry to adopt: clean captured reduce-only orphans after explicit activation.
export async function cleanupFlatSymbolExits(s,{assertCurrent}){
 const api=s.api,symbol=s.symbol;
 requireThat(api&&api.key&&s.busy&&typeof assertCurrent==='function'&&/^[A-Z0-9]{2,20}USDT$/.test(symbol),'chưa xác nhận bật AUTO cho mã');
 const owner=createHash('sha256').update(api.key).digest('hex');
 const path=join(s.dir,'adopt-flat-exits-'+symbol+'-'+owner+'.json');
 const verifyFlat=async()=>{
  for(let i=0;i<2;i++){
   await assertCurrent();const a=await s.inspect();
   requireThat(s.api===api&&a?.symbol===symbol&&a.dualSidePosition===false&&a.positionSourcesAgree===true&&
    a.positionBTC===0&&a.accountPositionBTC===0,'vị thế thay đổi trong khi dọn lệnh');
   const rows=await inventory(s);
   requireThat(rows.every(exitsOnly)&&rows.length===a.openOrders+a.openAlgos,'còn lệnh vào hoặc sàn chưa đồng bộ');
  }
  await assertCurrent();
 };
 await verifyFlat();
 let state=existsSync(path)?JSON.parse(readFileSync(path,'utf8')):null;
 const save=x=>{writeFileSync(path+'.tmp',JSON.stringify(x),{mode:0o600,flush:true});renameSync(path+'.tmp',path);};
 const entry={clientPrefix:'FLAT'};
 if(!state){
  const captured=await inventory(s);
  requireThat(captured.every(exitsOnly),'xuất hiện lệnh vào trong lúc xác minh');
  if(!captured.length)return;
  state={version:1,symbol,prefix:'FLAT',captured,created:{},pending:null};save(state);
 }
 await cleanupAdoptedExits(s,{entry,state,save,verifyFlat});
 await verifyFlat();const remaining=await inventory(s);
 if(existsSync(path))unlinkSync(path);
 requireThat(remaining.length===0,'còn lệnh mới ngoài danh sách xác nhận; bật AUTO lại để nhận danh sách mới');
}
