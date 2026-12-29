// Verified Binance OCC live history discovery; no order mutations or fabricated fills.
// Every trade is identified through a Binance orderId and verified OCCBTC client prefix.
import {syncKnownOrderFills} from './binance-live-stats.mjs';
const ROOT=/^OCC(?:BTC|M)-[0-9a-f]{14}$/;
const ALGO=/^(OCC(?:BTC|M)-[0-9a-f]{14})(?:-R[0-9a-f]{6})?-(GSL|SL[12]?|TP[123])$/;
const numericOrder=v=>/^[1-9][0-9]{0,23}$/.test(String(v??''))?String(v):null;
const sideFor=side=>side==='LONG'?'BUY':side==='SHORT'?'SELL':null;
// Binance allOrders/allAlgoOrders default to RECENT 7 DAYS even with limit 1000.
// Backfill 30 days using strictly <7-day requests; split saturated pages so
// old STOP fills cannot silently disappear from historical OCC statistics.
export const HISTORY_DAYS=30;
export async function fetchWindowedOrderHistory(api,endpoint,{now=Date.now(),days=HISTORY_DAYS,startTime=null,maxCalls=64,symbol='BTCUSDT'}={}){
 if(!['/fapi/v1/allOrders','/fapi/v1/allAlgoOrders'].includes(endpoint))
  throw Error('Unsupported history endpoint');
 const earliest=startTime??now-days*86400000,unique=new Map();
 if(!Number.isSafeInteger(earliest)||!Number.isSafeInteger(now)||now<earliest)
  throw Error('Invalid Binance order history window');
 let calls=0;
 async function scan(start,end){
  if(++calls>maxCalls)throw Error(endpoint+' exceeded bounded history request budget');
  const rows=await api.get(endpoint,{symbol,
   startTime:start,endTime:end,limit:1000});
  if(!Array.isArray(rows))throw Error('Invalid Binance order history');
  if(rows.length>=1000){
   if(start>=end)throw Error('History page saturated at one millisecond; cannot claim complete scan');
   const mid=Math.floor((start+end)/2);
   await scan(start,mid);await scan(mid+1,end);return;
  }
  const field=endpoint.endsWith('/allOrders')?'orderId':'algoId';
  for(const row of rows){
   const id=numericOrder(row?.[field]);
   if(!id)continue; // Invalid IDs cannot become OCC evidence.
   const current=unique.get(id);
   if(current&&JSON.stringify(current)!==JSON.stringify(row))
    throw Error('Conflicting Binance order IDs across windows');
   unique.set(id,row);
  }
 }
 let end=now;
 while(end>=earliest){
  const start=Math.max(earliest,end-(6*86400000-1));
  await scan(start,end);
  end=start-1;
 }
 return {rows:[...unique.values()],calls,startAt:earliest,checkedAt:now};
}
export async function discoverOCCOrderIds(api,ledger,{checkpoint=null,intent=null,symbol=ledger.symbol||'BTCUSDT',window=null,groupAliases={}}={}){
 const warnings=[];let discovered=0;
 const add=record=>{
  // A history scan can span an addition; resolve its durable alias at registration time.
  const aliases=typeof groupAliases==='function'?groupAliases():groupAliases;
  if(ledger.register({...record,groupId:aliases[record.groupId]||record.groupId}))discovered++;
 };
 let ordinary=[];
 try{
  ordinary=(await fetchWindowedOrderHistory(api,'/fapi/v1/allOrders',{symbol,...window})).rows;
 }catch(e){warnings.push('Chưa đồng bộ được lịch sử Entry: '+e.message);}

 for(const order of ordinary){
  const id=numericOrder(order?.orderId),client=String(order?.clientOrderId||'');
  const amount=Number(order?.executedQty);
  const hasRealFill=Number.isFinite(amount)&&amount>0&&
   (order?.status==='FILLED'||(['MARKET','LIMIT'].includes(order?.type)&&
    ['PARTIALLY_FILLED','CANCELED','EXPIRED','EXPIRED_IN_MATCH'].includes(order.status)));
  if(!id||!ROOT.test(client)||order.symbol!==symbol||
     !['MARKET','LIMIT'].includes(order.type)||order.positionSide!=='BOTH'||!hasRealFill||
     (order.reduceOnly===true||order.reduceOnly==='true')||!['BUY','SELL'].includes(order.side))continue;
  add({orderId:id,groupId:client,clientId:client,role:'ENTRY',side:order.side});
 }
 if(checkpoint?.entry){
  const entry=checkpoint.entry,prefix=String(entry.clientPrefix||'');
  const id=numericOrder(entry.orderId);
  if(ROOT.test(prefix)&&id){
   try{
    const o=await api.get('/fapi/v1/order',{symbol,orderId:id});
    if(o?.symbol===symbol&&String(o.orderId)===id&&o.clientOrderId===prefix&&
      ['MARKET','LIMIT'].includes(o.type)&&o.status==='FILLED'&&o.positionSide==='BOTH'&&
      o.side===sideFor(entry.side)&&Number(o.executedQty)>0)
     add({orderId:id,groupId:prefix,clientId:prefix,role:'ENTRY',side:o.side});
    else warnings.push('Entry OCC trong checkpoint không khớp lệnh Binance; không ghi lịch sử sai.');
   }catch(e){warnings.push('Không xác minh được Entry OCC cũ: '+e.message);}
  }
 }
 const allAlgos=[];
 try{
  const found=await fetchWindowedOrderHistory(api,'/fapi/v1/allAlgoOrders',{symbol,...window});
  allAlgos.push(...found.rows);
 }catch(e){warnings.push('Chưa đồng bộ được lịch sử Algo SL/TP: '+e.message);}
 // Checkpoint supplies exact Algo IDs even if allAlgoOrders did not include them.
 const tracked=[checkpoint?.stop,...checkpoint?.tps||[]].filter(x=>x?.id!=null);
 for(const saved of tracked){
  if(allAlgos.some(x=>String(x.algoId)===String(saved.id)))continue;
  try{
   const algo=await api.get('/fapi/v1/algoOrder',{symbol,algoId:String(saved.id)});
   if(algo)allAlgos.push(algo);
  }catch(e){warnings.push('Không xác minh được SL/TP #'+saved.id+': '+e.message);}
 }
 const registered=new Map(ledger.orders().map(o=>[o.order_id,o]));
 const ordinaryById=new Map(ordinary.map(o=>[String(o.orderId),o]));
 for(const a of allAlgos){
  const match=ALGO.exec(String(a?.clientAlgoId||''));
  const actual=numericOrder(a?.actualOrderId);
  if(!match||!actual||a.symbol!==symbol||a.positionSide!=='BOTH'||
    !['BUY','SELL'].includes(a.side))continue;
  const [client,group,suffix]=match;
  const stepped=suffix==='SL1'||suffix==='SL2';
  if(stepped&&(a.orderType!=='STOP_MARKET'||!(a.reduceOnly===true||a.reduceOnly==='true')))continue;
  const role=stepped||suffix==='GSL'?'SL':suffix;
  const previous=registered.get(actual);
  if(previous&&previous.client_id===client&&previous.role===role&&previous.side===a.side)continue;
  const canonicalGroup=checkpoint?.entry?.algoPrefix===group?
    checkpoint.entry.clientPrefix:group;
  // Verify an actual executed child order exists before attributing P&L.
  try{
   const child=ordinaryById.get(actual)??await api.get('/fapi/v1/order',{symbol,orderId:actual});
   if(child?.symbol!==symbol||String(child.orderId)!==actual||
      child.side!==a.side||(child.positionSide&&child.positionSide!=='BOTH')||
      !['FILLED','PARTIALLY_FILLED'].includes(child.status)||
      !(Number(child.executedQty)>0))continue;
   add({orderId:actual,groupId:canonicalGroup,clientId:client,role,side:a.side});
  }catch(e){warnings.push('Không xác minh được lệnh thực thi SL/TP #'+a.algoId+': '+e.message);}
 }
 // Recovery of a reverse reduceOnly close if the final ACK was never persisted.
 const emergency=['EMERGENCY_CLOSED','EMERGENCY_CLOSE_SENDING'].includes(intent?.phase);
 const owner=emergency?intent.clientId:intent?.oldClientId;
 if(ROOT.test(String(owner||''))&&ROOT.test(String(intent?.closeId||''))){
  try{
   const o=await api.get('/fapi/v1/order',{symbol,origClientOrderId:intent.closeId});
   if(o?.symbol===symbol&&o.clientOrderId===intent.closeId&&
     o.status==='FILLED'&&o.type==='MARKET'&&(o.reduceOnly===true||o.reduceOnly==='true')&&
     numericOrder(o.orderId)&&(!emergency||((!intent.closeOrderId||String(intent.closeOrderId)===String(o.orderId))&&
      o.positionSide==='BOTH'&&['BUY','SELL'].includes(o.side)&&Number(o.executedQty)===Number(intent.qty)&&Number(intent.qty)>0))){
    const role=emergency?'CLOSE':(['TP1','TP2','TP3','CLOSE'].includes(intent.role)?intent.role:'REVERSE');
    add({orderId:String(o.orderId),groupId:owner,
     clientId:intent.closeId,role,side:o.side});
   }
  }catch(e){warnings.push('Không xác minh được lệnh đóng đảo chiều: '+e.message);}
 }
 return {discovered,warnings};
}
// Query all recent BTCUSDT fills, including orders OCC can no longer identify.
// Binance caps each response at 1000 and prohibits fromId with time bounds.
// Recursively partition the 7-day interval instead of silently losing fills.
export async function fetchExchangeTrades7Days(api,{now=Date.now(),startTime=null,maxCalls=32,symbol='BTCUSDT'}={}){
 const first=Math.max(0,startTime==null?now-7*86400000:Number(startTime)),full=[];
 if(!Number.isSafeInteger(first)||!Number.isSafeInteger(now)||now<first||
    now-first>7*86400000)throw Error('Binance userTrades date window must be <=7 days');
 let calls=0;
 async function scan(start,end){
  if(++calls>maxCalls)throw Error('Binance userTrades exceeds bounded audit capacity; partial scan discarded');
  const rows=await api.get('/fapi/v1/userTrades',{
   symbol,startTime:start,endTime:end,limit:1000});
  if(!Array.isArray(rows))throw Error('Invalid Binance userTrades response');
  if(rows.length>=1000){
   if(start>=end)throw Error('At least 1000 fills at one timestamp; cannot claim a complete scan');
   const mid=Math.floor((start+end)/2);
   await scan(start,mid);
   await scan(mid+1,end);
   return;
  }
  for(const x of rows){
   if(x?.symbol!==symbol||!Number.isSafeInteger(Number(x.time))||
      Number(x.time)<start||Number(x.time)>end)
    throw Error('Inconsistent Binance account trade timestamps/symbol');
   full.push(x);
  }
 }
 await scan(first,now);
 const seen=new Set();
 for(const x of full){
  const id=String(x.id);
  if(seen.has(id))throw Error('Binance userTrades returned duplicate trade ID across windows');
  seen.add(id);
 }
 return {rows:full,checkedAt:now,requests:calls};
}
// Multi-window 30-day scan preserves actual historic BTC fills beyond the
// single 7-day Binance API default. All pages must succeed before committing.
export async function fetchExchangeTrades30Days(api,{now=Date.now(),maxCalls=96,symbol='BTCUSDT'}={}){
 const earliest=now-HISTORY_DAYS*86400000,all=[],seen=new Set();
 let requests=0;
 let end=now;
 while(end>=earliest){
  const start=Math.max(earliest,end-(6*86400000-1));
  const result=await fetchExchangeTrades7Days(api,{now:end,startTime:start,maxCalls:maxCalls-requests,symbol});
  requests+=result.requests;
  for(const row of result.rows){
   if(seen.has(String(row.id)))throw Error('Binance duplicated trade IDs across history windows');
   seen.add(String(row.id));all.push(row);
  }
  end=start-1;
 }
 return {rows:all,checkedAt:now,startAt:earliest,requests};
}
// Income is account-wide; only source of funding-inclusive Binance P&L.
// The original one-page, seven-day call missed old transactions. Binance
// allows seven days MAX per request, so scan 30 days in closed partitions.
export async function fetchIncome30Days(api,{now=Date.now(),maxCalls=64,symbol='BTCUSDT'}={}){
 const earliest=now-HISTORY_DAYS*86400000,all=[],seen=new Map();
 let requests=0;
 async function scan(start,end){
  if(++requests>maxCalls)throw Error('Income history exceeds request budget');
  const rows=await api.get('/fapi/v1/income',{symbol,
   startTime:start,endTime:end,limit:1000});
  if(!Array.isArray(rows))throw Error('Invalid Binance Income response');
  if(rows.length>=1000){
   if(start>=end)throw Error('Income saturated within one millisecond');
   const mid=Math.floor((start+end)/2);
   await scan(start,mid);await scan(mid+1,end);return;
  }
  for(const o of rows){
   if(o.symbol!==symbol)continue;
   const id=String(o.incomeType)+':'+String(o.tranId);
   const prior=seen.get(id);
   if(prior&&JSON.stringify(prior)!==JSON.stringify(o))
    throw Error('Conflicting Binance Income transaction ID');
   if(!prior){seen.set(id,o);all.push(o);}
  }
 }
 let end=now;
 while(end>=earliest){
  const start=Math.max(earliest,end-(6*86400000-1));
  await scan(start,end);end=start-1;
 }
 return {rows:all,startAt:earliest,checkedAt:now,requests};
}
export async function syncBinanceIncome(api,ledger,{now=Date.now(),symbol=ledger.symbol||'BTCUSDT'}={}){
 const scan=await fetchIncome30Days(api,{now,symbol});
 const newIncome=ledger.ingestIncome(scan.rows);
 ledger.markIncomeScan(scan.checkedAt,scan.startAt);
 return {newIncome,incomeCheckedAt:scan.checkedAt,incomeStartAt:scan.startAt};
}
export async function syncOCCLiveHistory(api,ledger,inputs={}){
 const symbol=ledger.symbol||'BTCUSDT';
 const found=await discoverOCCOrderIds(api,ledger,{...inputs,symbol});
 let exchangeTradesUpdated=false,newExchangeFills=0,accountRequests=0,newFillsFull=0;
 if(inputs.syncExchangeTrades===true){
  try{
   const audit=await fetchExchangeTrades30Days(api,{symbol});
   // Ingestion is atomic; don't record a "full scan" if pagination fails.
   newExchangeFills=ledger.ingestExchange(audit.rows,audit.checkedAt,audit.startAt);
   // Once discovered, all known OCC orderId fills can be matched directly.
   newFillsFull=ledger.ingest(audit.rows);
   accountRequests=audit.requests;exchangeTradesUpdated=true;
  }catch(e){found.warnings.push('Chưa quét đủ Binance userTrades 30 ngày: '+e.message);}
 }
 let incomeUpdated=false;
 if(inputs.syncIncome===true){
  try{
   const audit=await syncBinanceIncome(api,ledger,{symbol});
   incomeUpdated=true;found.newIncome=audit.newIncome;
  }catch(e){found.warnings.push('Binance Income chưa đối soát: '+e.message);}
 }
 let synced={tracked:ledger.orders().length,newFills:0,report:ledger.report()};
 try{synced=await syncKnownOrderFills(api,ledger);}
 catch(e){found.warnings.push('Không đồng bộ đầy đủ được fill Binance: '+e.message);}
 return {...found,...synced,newFills:synced.newFills+newFillsFull,
  exchangeTradesUpdated,newExchangeFills,accountRequests,report:ledger.report(),incomeUpdated};
}

const DAY=86400000,PNL_WINDOW=6*DAY;
// Binance evaluates retention when the request arrives. Its rolling cutoff
// can move while discovery is reading the recent page and its Algo children.
const retainedFrom=exchangeTime=>Math.max(1,exchangeTime-90*DAY+60000);
const orderRetentionError=message=>/\/fapi\/v1\/all(?:Algo)?Orders\b[^\n]*\(code -4166\)/.test(message);
// Backfill exchange ownership and executions from oldest to newest, so an
// algo created in one window can own a fill in a later one. Preserve local
// executions forever. The exchange only serves recent order / trade history.
export async function syncOCCPnlHistory(api,ledger,{now=api.exchangeNow?.()??Date.now(),recentOnly=false,archived=false,checkpoint=null,intent=null,groupAliases={}}={}){
 const symbol=ledger.symbol,oldest=retainedFrom(now);
 const recent=ledger.historyMeta('occ_pnl_recent_end');
 const archivedAt=ledger.historyMeta('occ_pnl_archived_at');
 if(archived&&archivedAt&&archivedAt<=now&&archivedAt>=recent)return {archiveComplete:true,skipped:true,newFills:0,checkedAt:recent};
 if(archivedAt>now)ledger.markOCCPnlWindow('occ_pnl_archived_at',0);
 let remaining=48,newFills=0;
 const reader={get(path,params){
  if(--remaining<0)throw Error('Tạm dừng đối chiếu P&L cho '+symbol+' ở giới hạn lượt đọc');
  return api.get(path,params);
 }};
 async function collect(start,wantedEnd,includeOpen){
  const key=includeOpen?'occ_pnl_recent_span':'occ_pnl_history_span';
  const span=ledger.historyMeta(key)||PNL_WINDOW,end=Math.min(wantedEnd,start+span-1);
  try{
   const window={startTime:start,now:end,maxCalls:16};
   const discovery=await discoverOCCOrderIds(reader,ledger,{symbol,window,groupAliases,
    checkpoint:includeOpen?checkpoint:null,intent:includeOpen?intent:null});
   const expired=discovery.warnings.find(orderRetentionError);
   if(expired)throw Error(expired);
   const trades=await fetchExchangeTrades7Days(reader,{symbol,startTime:start,now:end,maxCalls:16});
   newFills+=ledger.ingest(trades.rows);
   if(discovery.warnings.length)throw Error(discovery.warnings[0]);
  }catch(e){
   // Keep the cursor in place and shrink a dense page for the next pass.
   if(end>start&&/budget|capacity|saturat|giới hạn lượt đọc/i.test(e.message))
    ledger.markOCCPnlWindow(key,Math.max(1,Math.floor((end-start+1)/2)));
   throw e;
  }
  if(span<PNL_WINDOW)ledger.markOCCPnlWindow(key,Math.min(PNL_WINDOW,2*span));
  return end;
 }
 // A short overlap catches executions that take time to appear. Each
 // request, including known-order backfill, has explicit Binance time bounds.
 if(!archived||!recent||recent>now){
  const overlap=Math.min(10*60000,Math.floor((ledger.historyMeta('occ_pnl_recent_span')||PNL_WINDOW)/8));
  const start=Math.max(oldest,now-PNL_WINDOW+1,(recent<=now?recent:0)+1-overlap);
  const end=await collect(Math.min(start,now),now,true);
  ledger.markOCCPnlWindow('occ_pnl_recent_end',end);
  if(recentOnly)return {newFills,checkedAt:end};
 }
 const completed=ledger.historyMeta('occ_pnl_history_completed_at');
 if(completed&&completed<=now&&!archived&&now-completed<7*DAY)return {newFills,checkedAt:now};
 // Refresh the historical sweep weekly to find long-lived conditionals that
 // filled after their creation window was first scanned.
 const previousEnd=ledger.historyMeta('occ_pnl_history_end');
 const cursor=!completed&&previousEnd<=now?previousEnd:null;
 let start=Math.min(now,Math.max(oldest,(cursor||0)+1)),end;
 try{end=await collect(start,now,false);}
 catch(error){
  if(!orderRetentionError(error.message))throw error;
  // Correct a stale PC clock or a slow pass from the exchange's public clock.
  // Retry this read once, and only if the rejected boundary has actually aged out.
  const {serverTime}=await reader.get('/fapi/v1/time',{});
  if(!Number.isSafeInteger(serverTime)||serverTime<=0||start>serverTime-90*DAY)throw error;
  start=retainedFrom(serverTime);
  if(start>now)throw error;
  end=await collect(start,now,false);
 }
 // A PC can be off longer than the retention horizon. Record where verified
 // coverage resumes, without deleting fills already stored before that date.
 if(start!==cursor+1||!ledger.historyMeta('occ_pnl_history_start'))
  ledger.markOCCPnlWindow('occ_pnl_history_start',start);
 if(completed)ledger.markOCCPnlWindow('occ_pnl_history_completed_at',0);
 ledger.markOCCPnlWindow('occ_pnl_history_end',end);
 if(end===now){
  ledger.markOCCPnlWindow('occ_pnl_history_completed_at',now);
  if(archived)ledger.markOCCPnlWindow('occ_pnl_archived_at',now);
 }
 return {newFills,checkedAt:now,historyStartAt:ledger.historyMeta('occ_pnl_history_start'),
  historyEndAt:end,archiveComplete:archived&&end===now};
}

// Share the background request budget across all symbols. This worker never
// holds the execution coordinator; slow history reads cannot queue orders.
export function createOCCPnlHistoryPoll(portfolio){
 let running=false,lastSymbol=null;
 const nextAttempt=new Map();
 return async()=>{
  if(running)return;
  running=true;
  try{
   const sessions=portfolio.pnlHistorySessions(),symbols=[...sessions.keys()];
   const cursor=symbols.indexOf(lastSymbol),now=Date.now();
   for(let n=0;n<symbols.length;n++){
    const symbol=symbols[(cursor+1+n)%symbols.length],s=sessions.get(symbol);
    if((!s.archived&&(!s.api||s.busy||s.connecting||s.historySyncTask))||
       now<(nextAttempt.get(symbol)||0))continue;
    lastSymbol=symbol;
    // Unavailable history must not consume the next poll for other markets
    // or produce identical audit errors every minute.
    nextAttempt.set(symbol,now+15*60000);
    const result=await s.refreshOCCPnlHistory({archived:s.archived===true});
    if(result!==null)nextAttempt.set(symbol,now+60000);
    if(!s.archived||!result?.skipped)break;
   }
   for(const symbol of nextAttempt.keys())if(!sessions.has(symbol))nextAttempt.delete(symbol);
  }finally{running=false;}
 };
}
