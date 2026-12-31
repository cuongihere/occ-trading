import {hasContinuation,addContinuation,recoverContinuation,continuationHistory} from './futures-continuation.mjs';
import {isPositionReference,verifyAdoptedExposure,custodyAccount,onlyWatchedEntriesRemoved} from './futures-adopt-position.mjs';
// Browser-based BTCUSDT connection; credentials exist only in server memory.
// Futures thật auto-trade is an opt-in isolated executor; production order placement remains gated.
import {randomBytes,createHash} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,mkdirSync,renameSync,appendFileSync,statSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {FuturesTransport} from './futures-transport.mjs';
import {validateLiveConfig,floorStep,previewLiveSizing} from './futures-sizing.mjs';
import {draftProtectedOrder} from './futures-order-plan.mjs';
import {ProtectionCoordinator} from './futures-protection-orchestrator.mjs';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';
import {WindowsCredentialVault} from './futures-credential-vault.mjs';
import {analyzeFuturesPosition} from './futures-position-analysis.mjs';
import {projectCompactSLTP} from './futures-compact-pnl.mjs';
import {validateManagedExit,manualExitControls} from './futures-manual-exit.mjs';
import {LiveStatsLedger} from './binance-live-stats.mjs';
import {syncOCCLiveHistory,syncOCCPnlHistory} from './futures-live-history.mjs';
import {installLimitEntry,readVerifiedLimit} from './futures-limit-entry.mjs';
import {adoptedEntrySummary,restoreAdoptedEntries} from './futures-adopt-pending.mjs';
import {installAutoReconcile} from './futures-auto-reconcile.mjs';
import {installProtectionRepair} from './futures-protection-repair.mjs';
import {symbolExecutionFilters} from './futures-symbol-filters.mjs';
import {readReversalIntent,isReversalIntent,reversalProtection,verifyReversalAlgos,verifyTerminalProtectionLeg,
 finishReversalClose} from './futures-reversal-recovery.mjs';

import {isEntryPrefix,verifyAlreadyClosedProtection} from './futures-closed-checkpoint.mjs';
import {verifyEmptySymbol} from './futures-flat-proof.mjs';
import {advanceStepStop,verifyOfflineTakeProfits} from './futures-step-stop.mjs';
import {matchesManagedStop,recordedProtectionLeg,isSteppedStop} from './futures-managed-stop.mjs';

const DEFAULT={side:'BOTH',marginUSDT:20,leverage:5,slPercent:1,tpMode:'Percent',
 tp1Val:1,tp2Val:2,tp3Val:3,tp1Qty:33,tp2Qty:33,reverseOnSignal:false};
const safeJSON=(value)=>JSON.parse(JSON.stringify(value));
export class BrowserFutures{
 constructor({dataDir,transportFactory=null,credentialVault=null,symbol='BTCUSDT',managedOtherSymbols=()=>[]}){
  if(!/^[A-Z0-9]{2,20}USDT$/.test(symbol))throw Error('Invalid managed USDT perpetual symbol');
  this.symbol=symbol;
  this.managedOtherSymbols=managedOtherSymbols;
  const btcOnly=symbol==='BTCUSDT';
  const filename=(btc,other)=>btcOnly?btc:other;
  this.dir=resolve(dataDir);this.path=resolve(this.dir,filename('futures-browser-settings.json','futures-'+symbol+'-settings.json'));
  this.intentPath=resolve(this.dir,filename('futures-live-intent.json','futures-'+symbol+'-intent.json'));
  this.protectionPath=resolve(this.dir,filename('futures-live-protection.json','futures-'+symbol+'-protection.json'));
  this.stepStopPath=resolve(this.dir,'futures-'+symbol+'-step-stop.json');
  this.reversalPath=resolve(this.dir,filename('futures-last-reversal.json','futures-'+symbol+'-last-reversal.json'));
  this.ledgerPath=resolve(this.dir,filename('binance-live-stats.sqlite','binance-'+symbol+'-live-stats.sqlite'));
  const {inheritDefault,...local}=existsSync(this.path)?JSON.parse(readFileSync(this.path,'utf8')):DEFAULT;
  this.inheritDefault=inheritDefault===true;
  this.config=validateLiveConfig(local);
  this.transportFactory=transportFactory||((params)=>new FuturesTransport(params));
  if(!btcOnly&&!credentialVault)throw Error('Non-BTC session requires a non-persisting credential adapter');
  this.vault=credentialVault||new WindowsCredentialVault(resolve(this.dir,'futures-api.dpapi.json'));
  this.squarePublisher=null;
  this.lastAccountSync=null;
  this.api=null;this.environment=null;this.account=null;this.filters=null;this.connecting=false;
  this.armed=false;this.armEpoch=0;this.busy=false;this.halted=false;this.error=null;this.events=[];this.activeProtection=null;
  this.recoveryStatus='idle';this.lastRecoveryCheck=null;this.restoreTask=null;
  this.stepMonitorRecovery=null; // Only a failure observed by this running monitor can auto-resolve.
  this.lastReversal=existsSync(this.reversalPath)?JSON.parse(readFileSync(this.reversalPath,'utf8')):null;
  this.reverseSettleWait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  this.pendingLimit=null;this.observeExistingOnly=false;
  this.historySyncTask=null;this.lastHistorySync=0;this.lastIncomeSync=0;this.lastExchangeTradeSync=0;this.lastExchangeTradeAttempt=0;this.historyError=null;this.historyCount=0;this.lastEntryTiming=null;
  this.pnlHistoryTask=null;
  const unresolved=existsSync(this.intentPath)?JSON.parse(readFileSync(this.intentPath,'utf8')):null;
  if(['LIMIT_SENDING','LIMIT_PENDING','LIMIT_CANCEL_SENDING','LIMIT_PARTIAL_CLOSE_SENDING'].includes(unresolved?.phase))
   this.pendingLimit={...unresolved};
  // A previous cancel may have reached Binance. Never send a second DELETE
  // when the process restarts with an unknown cancellation acknowledgement.
  this.restoredPendingLimit=!!this.pendingLimit;
  restoreAdoptedEntries(this);
  this.limitCancelUncertain=unresolved?.phase==='LIMIT_CANCEL_SENDING';
  const prior=existsSync(this.protectionPath)?new ProtectionCheckpoint(this.protectionPath).load():null;
  this.previousProtection=prior&&prior.phase!=='IDLE'?prior:null; // Untrusted until signed exchange readback.
  if((unresolved&&unresolved.phase!=='CLEARED')||(prior&&prior.phase!=='IDLE')||this.hasPendingStepStop()||hasContinuation(this)){
   this.halted=true;this.error='Có lệnh Futures thật chưa đối soát sau lần chạy trước. Kiểm tra Binance Futures thật trước khi tạo lệnh mới.';
  }
 }
 hasPendingStepStop(){return existsSync(this.stepStopPath);}
 assertNoPendingStepStop(){
  if(hasContinuation(this))throw Error(this.symbol+' · Đang đối soát lần vào thêm; chưa thực hiện thao tác khác.');
  if(this.hasPendingStepStop())throw Error(this.symbol+' · Lần đổi SL chưa xác minh xong. Tắt AUTO và chọn Đối soát.');
 }
 rememberStepMonitorFailure(message,remaining=6){
  const entry=this.activeProtection?.entry;
  this.stepMonitorRecovery=entry&&remaining>0?{
   api:this.api,entryId:String(entry.orderId),clientId:entry.clientPrefix,message,remaining
  }:null;
 }
 log(type,message,details={}){
  const clean=value=>{
   let out=String(value??'');
   for(const secret of [this.api?.key,this.api?.secret])if(typeof secret==='string'&&secret.length>=8)out=out.split(secret).join('[REDACTED]');
   return out.replace(/(signature|api[_-]?key|api[_-]?secret|x-mbx-apikey)([=:]\s*)[^&\s,]+/gi,'$1$2[REDACTED]').slice(0,800);
  };
  const context=this.auditSignal||this.pendingLimit||null;
  const event={at:Date.now(),symbol:this.symbol,type:clean(type),message:clean(message),
   signalId:context?.id||context?.signalId||null,barTime:context?.barTime||context?.signalBarTime||null};
  for(const key of ['side','orderType','quantity','price','orderId','clientId','status','executedQty','reason','triggerPrice','candleClose','expiresAt','signalDelayMs','queueWaitMs','exchangeTime','localClockOffsetMs']){
   const v=details[key];if(typeof v==='number'&&Number.isFinite(v))event[key]=v;else if(typeof v==='string')event[key]=clean(v);
  }
  this.events.push(event);this.events=this.events.slice(-50);
  try{
   const file=resolve(this.dir,'bot-activity.jsonl');
   mkdirSync(this.dir,{recursive:true,mode:0o700});
   if(existsSync(file)&&statSync(file).size>=4*1024*1024)renameSync(file,file+'.previous');
   appendFileSync(file,JSON.stringify(event)+'\n',{encoding:'utf8',mode:0o600});
   this.auditWriteError=null;
  }catch(e){this.auditWriteError='Không lưu được nhật ký bot';}
 }
 // Diagnostic only. Never let a log write interrupt a partially executed reversal.
 markReversal(stage,info={}){
  this.lastReversal={...this.lastReversal,...info,stage,updatedAt:Date.now()};
  try{
   mkdirSync(dirname(this.reversalPath),{recursive:true});
   const path=this.reversalPath+'.tmp';
   writeFileSync(path,JSON.stringify(this.lastReversal,null,2),{mode:0o600});
   renameSync(path,this.reversalPath);
  }catch(e){this.log('REVERSE_STATUS_WRITE_FAILED',String(e.message||e).slice(0,140));}
  this.log('REVERSE_STATUS',stage+(info.targetSide?' '+info.targetSide:'')+
   (info.reason?' · '+String(info.reason).slice(0,110):''));
 }
 setSquarePublisher(publisher){this.squarePublisher=publisher;}
 // A Square failure MUST NOT alter BTC position, SL/TP, or halt trading.
 notifySquareProtected(result){
  if(this.symbol!=='BTCUSDT'||!this.squarePublisher)return;
  Promise.resolve().then(()=>this.squarePublisher.onProtected(result))
   .then(out=>{if(out?.status==='SENT')this.log('SQUARE_POSTED','Bài BTCUSDT đã đăng Binance Square.');})
   .catch(e=>this.log('SQUARE_FAILED','Square: '+String(e.message||e).slice(0,180)));
 }
 // Store independently from Paper SQLite; reopening OCC must not reset real fills.
 // Provenance tracking is diagnostic only; failure must not affect
 // Binance entry/protection, reverse logic or risk checkpoints.
 recordVerifiedSignal({orderId,clientId,signal}){
  try{
   if(!signal||!Number.isSafeInteger(Number(signal.barTime)))return false;
   const ledger=new LiveStatsLedger(this.ledgerPath,{symbol:this.symbol});
   try{
    return ledger.recordEntrySignal({
     groupId:clientId,orderId,side:signal.side,
     barTime:Number(signal.barTime),confirmAt:Number(signal.barTime)+900000,
     signalClose:Number(signal.candleClose),triggerPrice:Number(signal.triggerPrice),
     crossMA:Number(signal.crossPrice)
    });
   }finally{ledger.close();}
  }catch(e){
   this.log('SIGNAL_AUDIT_FAILED',String(e.message||e).slice(0,180));
   return false;
  }
 }
 registerRealOrder({orderId,groupId,clientId,role,side}){
  const path=this.ledgerPath;
  mkdirSync(this.dir,{recursive:true});
  const ledger=new LiveStatsLedger(path,{symbol:this.symbol});
  try{return ledger.register({orderId,groupId:continuationHistory(this).aliases[groupId]||groupId,clientId,role,side});}
  finally{ledger.close();}
 }
 async refreshOCCPnlHistory({recentOnly=false}={}){
  if(this.pnlHistoryTask){
   if(!recentOnly)return this.pnlHistoryTask;
   // A final symbol removal needs a fresh read after the Flat check, even
   // when an older background pass was already running.
   await this.pnlHistoryTask;
  }
  const api=this.api;
  if(!api||!this.account)return null;
  const task=(async()=>{
   mkdirSync(this.dir,{recursive:true});
   const ledger=new LiveStatsLedger(this.ledgerPath,{symbol:this.symbol});
   try{
    const checkpoint=this.activeProtection||this.previousProtection;
    const intent=existsSync(this.intentPath)?JSON.parse(readFileSync(this.intentPath,'utf8')):null;
    return await syncOCCPnlHistory(api,ledger,{checkpoint,intent,recentOnly,groupAliases:()=>continuationHistory(this).aliases});
   }finally{ledger.close();}
  })().catch(e=>{this.log('PNL_HISTORY_ERROR','Chưa đồng bộ đủ P&L '+this.symbol+' · '+e.message);return null;});
  this.pnlHistoryTask=task;
  try{return await task;}finally{if(this.pnlHistoryTask===task)this.pnlHistoryTask=null;}
 }
 async refreshRealHistory({force=false}={}){
  if(!this.api||!this.account)return null;
  if(this.historySyncTask)return this.historySyncTask;
  if(!force&&Date.now()-this.lastHistorySync<(this.symbol==='BTCUSDT'?60000:900000))return null;
  this.historySyncTask=(async()=>{
   mkdirSync(this.dir,{recursive:true});
   const ledger=new LiveStatsLedger(this.ledgerPath,{symbol:this.symbol});
   try{
    const intent=existsSync(this.intentPath)?JSON.parse(readFileSync(this.intentPath,'utf8')):null;
    const checkpoint=this.activeProtection||this.previousProtection;
    // Income endpoint has a high Binance request weight; only sample every
    // five minutes, or at an explicit manual refresh/reconnect.
    const syncIncome=force||Date.now()-this.lastIncomeSync>=(this.symbol==='BTCUSDT'?300000:1800000);
    const syncExchangeTrades=force||Date.now()-this.lastExchangeTradeAttempt>=(this.symbol==='BTCUSDT'?300000:1800000);
    if(syncExchangeTrades)this.lastExchangeTradeAttempt=Date.now();
    const result=await syncOCCLiveHistory(this.api,ledger,{
     checkpoint,intent,syncIncome,syncExchangeTrades,groupAliases:()=>continuationHistory(this).aliases});
    if(result.incomeUpdated)this.lastIncomeSync=Date.now();
    if(result.exchangeTradesUpdated)this.lastExchangeTradeSync=Date.now();
    this.historyCount=result.report.summary.closed;
    this.historyError=result.warnings.length?result.warnings.slice(0,2).join(' | '):null;
    this.lastHistorySync=Date.now();
    this.log('HISTORY_SYNC','Đã lưu '+result.newFills+' fill OCC, '+result.newExchangeFills+
     ' fill Binance toàn tài khoản; '+this.historyCount+' vị thế OCC đã đóng.');
    return result;
   }catch(e){
    this.historyError='Chưa đồng bộ được lịch sử Binance: '+e.message;
    this.log('HISTORY_FAILED',this.historyError);
    return null;
   }finally{ledger.close();}
  })();
  try{return await this.historySyncTask;}
  finally{this.historySyncTask=null;}
 }
 sizingPreview(input,price){
  if(!this.api||!this.filters)return {status:'unavailable',message:'Kết nối Binance API để xác nhận bước khối lượng BTCUSDT.'};
  return previewLiveSizing({stepStopEnabled:this.config.stepStopEnabled,stepStopBufferPct:this.config.stepStopBufferPct??0,...input},this.filters,price,this.account?.availableUSDT);
 }
 setReverseOnSignal(enabled){
  if(typeof enabled!=='boolean')throw Error('Công tắc đảo chiều phải là ON hoặc OFF');
  if(this.busy||this.pendingLimit||hasContinuation(this))throw Error('Đang xử lý/đợi LIMIT OCC, không đổi chế độ đảo chiều lúc này');
  const next=validateLiveConfig({...this.config,reverseOnSignal:enabled});
  mkdirSync(this.dir,{recursive:true});
  const temp=this.path+'.tmp';
  writeFileSync(temp,JSON.stringify(next,null,2),{mode:0o600});renameSync(temp,this.path);
  this.config=next;this.inheritDefault=false;
  this.log('REVERSE_MODE',enabled?'ĐẢO CHIỀU ON: khi an toàn mới đảo theo tín hiệu OCC.':'ĐẢO CHIỀU OFF: giữ lệnh đến SL/TP.');
  return this.snapshot();
 }
 saveConfig(input,{inheritDefault=false}={}){
  if(this.armed||this.busy||this.activeProtection||this.previousProtection||this.pendingLimit||hasContinuation(this))throw Error('Tắt Auto và xử lý hết LIMIT/vị thế Futures trước khi sửa cấu hình');
  const next=validateLiveConfig({stepStopEnabled:this.config.stepStopEnabled,stepStopBufferPct:this.config.stepStopBufferPct??0,...input});
  delete next.inheritDefault;
  mkdirSync(this.dir,{recursive:true});
  const temp=this.path+'.tmp';
  writeFileSync(temp,JSON.stringify(inheritDefault?{...next,inheritDefault:true}:next,null,2),{mode:0o600});
  renameSync(temp,this.path);
  this.config=next;this.inheritDefault=inheritDefault;
  return this.config;
 }
 saveIntent(record){
  mkdirSync(dirname(this.intentPath),{recursive:true});
  const temp=this.intentPath+'.tmp';writeFileSync(temp,JSON.stringify(record,null,2),{mode:0o600});renameSync(temp,this.intentPath);
 }
 snapshot(){
  return {symbol:this.symbol,connected:!!this.api&&!!this.account,environment:this.environment,armed:this.armed,
   realFuturesOnly:true,halted:this.halted,busy:this.busy,error:this.error,
   autoRequested:!!this.autoEnableRequest,autoWaitReason:this.autoEnableRequest?.reason,adoptedEntries:adoptedEntrySummary(this),
   recoveryStatus:this.recoveryStatus,lastRecoveryCheck:this.lastRecoveryCheck,
   lastHistorySync:this.lastHistorySync,lastIncomeSync:this.lastIncomeSync,
   lastExchangeTradeSync:this.lastExchangeTradeSync,
   historyError:this.historyError,historyCount:this.historyCount,
   protectedPosition:this.activeProtection?{entry:this.activeProtection.entry,stop:this.activeProtection.stop,tps:this.activeProtection.tps}:null,
   continuation:{count:this.activeProtection?.entry?.continuation?.count||0,pending:hasContinuation(this)},
   config:this.config,account:this.account,credentialSaved:this.vault.exists(),lastAccountSync:this.lastAccountSync,
   canResumeManaged:this.canResumeManagedPosition(),observeExistingOnly:this.observeExistingOnly,
   lastEntryTiming:this.lastEntryTiming,lastReversal:this.lastReversal,
   pendingLimit:this.pendingLimit?{
    side:this.pendingLimit.side,price:this.pendingLimit.price,qty:this.pendingLimit.qty,
    expiresAt:this.pendingLimit.expiresAt,clientId:this.pendingLimit.clientId,
    orderId:this.pendingLimit.orderId}:null,
   events:this.events.slice(-20),
   warning:'Giao dịch tiền thật có thể mất vốn. API Key/Secret chỉ giữ trong RAM; cần xác nhận mỗi khi bật Auto.'};
 }
 // Read-only exchange inspection works while AUTO is halted after restart.
 // No checkpoint mutation, order placement or inferred fills.
 async positionAnalysis({referencePrice=null}={}){
  if(!this.api)throw Error('Chưa kết nối Binance Futures API');
  if(this.busy)return {status:'syncing',fetchedAt:Date.now(),warnings:['Đang thực hiện giao dịch/đối soát; chờ dữ liệu Binance ổn định.']};
  const [riskRows,algoOrders,openOrders]=await Promise.all([
   this.api.get('/fapi/v3/positionRisk',{symbol:this.symbol}),
   this.api.get('/fapi/v1/openAlgoOrders',{symbol:this.symbol}),
   this.api.get('/fapi/v1/openOrders',{symbol:this.symbol})
  ]);
  const analysis=analyzeFuturesPosition({riskRows,algoOrders,openOrders,
   checkpoint:this.activeProtection||this.previousProtection,
   managed:!!this.activeProtection,leverage:this.account?.leverage,fetchedAt:Date.now(),symbol:this.symbol});
  const compact=projectCompactSLTP({position:analysis.position,config:this.config,filters:this.filters,
   referencePrice,availableUSDT:this.account?.availableUSDT});
  const protectedOrder=this.activeProtection||this.previousProtection;
  const intent=existsSync(this.intentPath)?JSON.parse(readFileSync(this.intentPath,'utf8')):null;
  const manual=manualExitControls(analysis,protectedOrder,{
   halted:this.halted,intentPhase:intent?.phase,busy:this.busy||this.hasPendingStepStop()||!!this.stepMonitorRecovery});
  return {...analysis,compact,manual,halted:this.halted,armed:this.armed};
 }
 async inspect(){
  if(!this.api)throw Error('Chưa kết nối API');
  await this.api.syncClock();
  // The V3 positionRisk API deliberately omits symbols without positions/orders.
  // Never treat an absent BTCUSDT row as a failed API connection.
  const [account,mode,config,positions,orders,algos,info]=await Promise.all([
   this.api.get('/fapi/v2/account'),this.api.get('/fapi/v1/positionSide/dual'),
   this.api.get('/fapi/v1/symbolConfig',{symbol:this.symbol}),
   this.api.get('/fapi/v3/positionRisk',{symbol:this.symbol}),
   this.api.get('/fapi/v1/openOrders',{symbol:this.symbol}),
   this.api.get('/fapi/v1/openAlgoOrders',{symbol:this.symbol}),
   this.api.get('/fapi/v1/exchangeInfo')]);
  if(!account||typeof account!=='object'||!Array.isArray(account.assets))
   throw Error('Binance /fapi/v2/account: thiếu assets; kiểm tra quyền đọc tài khoản Futures');
  if(!mode||typeof mode.dualSidePosition!=='boolean')
   throw Error('Binance /fapi/v1/positionSide/dual: dữ liệu One-way/Hedge không hợp lệ');
  if(!Array.isArray(config))throw Error('Binance /fapi/v1/symbolConfig: phản hồi không phải danh sách');
  const c=config.find(x=>x?.symbol===this.symbol);
  if(!c)throw Error('Binance /fapi/v1/symbolConfig: không có cấu hình '+this.symbol);
  if(!Array.isArray(positions))throw Error('Binance /fapi/v3/positionRisk: phản hồi không phải danh sách');
  if(!Array.isArray(orders))throw Error('Binance /fapi/v1/openOrders: phản hồi không phải danh sách');
  if(!Array.isArray(algos))throw Error('Binance /fapi/v1/openAlgoOrders: phản hồi không phải danh sách');
  if(!info||!Array.isArray(info.symbols))
   throw Error('Binance /fapi/v1/exchangeInfo: thiếu thông tin hợp đồng');
  const market=info.symbols.find(x=>x?.symbol===this.symbol&&['PERPETUAL','TRADIFI_PERPETUAL'].includes(x.contractType)&&x.status==='TRADING'&&
   (x.quoteAsset==='USDT'||(this.symbol==='BTCUSDT'&&x.quoteAsset==null))&&
   (x.marginAsset==='USDT'||(this.symbol==='BTCUSDT'&&x.marginAsset==null)));
  if(!market)throw Error('Binance /fapi/v1/exchangeInfo: '+this.symbol+' Perpetual chưa ở trạng thái TRADING');
  const f=k=>market?.filters?.find(x=>x.filterType===k);
  const marketLot=f('MARKET_LOT_SIZE'),regularLot=f('LOT_SIZE');
  const lot=marketLot&&Number(marketLot.stepSize)>0&&Number(marketLot.minQty)>0?marketLot:regularLot;
  // BTC retains its legacy exchange sizing. Other symbols must satisfy
  // market-entry AND protective-algo LOT_SIZE filters, with verified minima.
  this.filters=this.symbol==='BTCUSDT'?{
   stepSize:Number(lot?.stepSize),minQty:Number(lot?.minQty),
   maxQty:Number(lot?.maxQty)||Infinity,
   minNotional:Number(f('MIN_NOTIONAL')?.notional||0),
   tickSize:Number(f('PRICE_FILTER')?.tickSize)
  }:symbolExecutionFilters(market,{strict:true});
  if(!(this.filters.stepSize>0)||!(this.filters.minQty>0)||!(this.filters.tickSize>0))
   throw Error('Binance /fapi/v1/exchangeInfo: thiếu quy tắc bước khối lượng hoặc giá '+this.symbol);
  const usdt=account.assets.find(x=>x.asset==='USDT');
  if(!usdt)throw Error('Binance /fapi/v2/account: không thấy tài sản USDT Futures');
  const availableUSDT=Number(usdt.availableBalance),walletUSDT=Number(usdt.walletBalance);
  if(!Number.isFinite(availableUSDT)||!Number.isFinite(walletUSDT))
   throw Error('Binance /fapi/v2/account: số dư USDT không hợp lệ');
  const matching=positions.filter(x=>x?.symbol===this.symbol);
  if(matching.some(x=>x.positionSide!=='BOTH')||matching.length>1)
   throw Error('Binance /fapi/v3/positionRisk: vị thế '+this.symbol+' không ở chế độ One-way');
  const p=matching[0]??null;
  const positionBTC=p?Number(p.positionAmt):0; // An absent V3 record means FLAT.
  if(!Number.isFinite(positionBTC))throw Error('Binance /fapi/v3/positionRisk: số lượng '+this.symbol+' không hợp lệ');
  // Keep the independent account evidence for mutation-sensitive settlement.
  // Missing/blank values must not become a false zero via Number(null/'').
  const validAmount=value=>{
   if(typeof value==='number')return Number.isFinite(value);
   if(typeof value!=='string'||!/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value))return false;
   const parsed=Number(value);
   return Number.isFinite(parsed)&&(parsed!==0||!/[1-9]/.test(value));
  };
  const ownAccount=Array.isArray(account.positions)?account.positions.filter(x=>x?.symbol===this.symbol):[];
  const accountPositionBTC=ownAccount.length===1&&ownAccount[0].positionSide==='BOTH'&&
   validAmount(ownAccount[0].positionAmt)?Number(ownAccount[0].positionAmt):null;
  // This V3 request is scoped to one symbol. A foreign or malformed row is
  // evidence of an invalid response, even when filtering it leaves no rows.
  const positionSourcesAgree=matching.length===positions.length&&accountPositionBTC!==null&&
   (!p||validAmount(p.positionAmt))&&accountPositionBTC===positionBTC;
  const leverage=Number(c.leverage);
  if(!Number.isInteger(leverage)||leverage<=0)
   throw Error('Binance /fapi/v1/symbolConfig: đòn bẩy '+this.symbol+' không hợp lệ');
  const totalWallet=Number(account.totalWalletBalance),totalMargin=Number(account.totalMarginBalance),
   totalUnrealized=Number(account.totalUnrealizedProfit),initialMargin=Number(account.totalInitialMargin);
  const unrealizedBTC=p?Number(p.unRealizedProfit??p.unrealizedProfit??0):0;
  const markPrice=p?Number(p.markPrice??0):null;
  const liquidationPrice=p?Number(p.liquidationPrice??0):null;
  this.account={
   symbol:this.symbol,contractType:market.contractType,dualSidePosition:mode.dualSidePosition,
   marginType:c.marginType,leverage,canTrade:account.canTrade===true,
   hasOtherPositions:Array.isArray(account.positions)&&account.positions.some(
    x=>x.symbol!==this.symbol&&Number(x.positionAmt)!==0&&
     !new Set(this.managedOtherSymbols()).has(x.symbol)),
   hasUnknownOrders:orders.length>0||algos.length>0,
   positionBTC,accountPositionBTC,positionSourcesAgree,entryPrice:p?Number(p.entryPrice)||0:0,availableUSDT,walletUSDT,
   totalWalletUSDT:Number.isFinite(totalWallet)?totalWallet:walletUSDT,
   equityUSDT:Number.isFinite(totalMargin)?totalMargin:walletUSDT+(Number.isFinite(totalUnrealized)?totalUnrealized:0),
   unrealizedUSDT:Number.isFinite(totalUnrealized)?totalUnrealized:unrealizedBTC,
   initialMarginUSDT:Number.isFinite(initialMargin)?initialMargin:0,
   btcUnrealizedUSDT:unrealizedBTC,
   markPrice:Number.isFinite(markPrice)&&markPrice>0?markPrice:null,
   liquidationPrice:Number.isFinite(liquidationPrice)&&liquidationPrice>0?liquidationPrice:null,
   openOrders:orders.length,openAlgos:algos.length
  };
  this.lastAccountSync=Date.now();
  return this.account;
 }
 async connect({apiKey,apiSecret,environment='production',remember=true}){
  if(this.armed||this.busy||this.connecting||this.activeProtection||(this.pendingLimit&&this.api))
   throw Error('Tắt Auto và hủy LIMIT trước khi đổi API');
  if(environment!=='production')throw Error('Chỉ sử dụng Binance Futures thật');
  if(typeof apiKey!=='string'||typeof apiSecret!=='string'||apiKey.length<8||apiSecret.length<8)
   throw Error('Nhập đầy đủ API Key và Secret');
  if(this.pendingLimit){
   // New LIMITs bind the account key at submission, including sessions
   // where the operator chose not to save their secret on this PC.
   const original=this.vault.exists()?this.vault.load():null;
   const bound=Object.hasOwn(this.pendingLimit,'accountKeyFingerprint');
   if(bound&&this.pendingLimit.accountKeyFingerprint!==createHash('sha256').update(apiKey).digest('hex'))
    throw Error('LIMIT thuộc API khác với khóa đã lưu; không đổi tài khoản khi còn lệnh chưa đối soát');
   if(!bound&&(!original||original.apiKey!==apiKey||original.apiSecret!==apiSecret))
    throw Error('LIMIT cũ cần đúng API Binance đã mã hóa để xác minh tài khoản trước khi nhận quản lý');
  }
  this.api?.close();this.api=null;this.account=null;this.environment='production';
  this.connecting=true;
  try{
   this.api=this.transportFactory({apiKey,apiSecret,environment:'production',
    productionConsent:'I_ACCEPT_LIVE_BTCUSDT',allowedSymbols:[this.symbol],
    unifiedConsent:this.symbol==='BTCUSDT'?null:'OCC_UNIFIED_SYMBOL_EXECUTOR'});
   await this.inspect();
   // A saved key alone does not prove ownership of a legacy peer's LIMIT.
   // Bind its exact signed Order ID/client ID/side/price/quantity before polling.
   if(this.pendingLimit)await readVerifiedLimit(this,this.pendingLimit);
   this.error=this.halted?this.error:null;
   if(remember===true)this.vault.save({apiKey,apiSecret});
   else if(remember===false&&this.vault.exists())this.vault.delete();
   this.log('CONNECTED','Đã xác minh Binance Futures thật; Auto mặc định OFF');
   // Recover the existing position or its verified flat cleanup. AUTO stays OFF.
   await this.reconcileClosedAfterReconnect();
  }
  catch(e){this.api?.close();this.api=null;this.account=null;this.error=e.message;throw e;}
  finally{this.connecting=false;}
  return this.snapshot();
 }
 async restoreSavedConnection(){
  if(this.restoreTask)return this.restoreTask;
  if(this.api&&this.account)return this.snapshot();
  if(!this.vault.exists())return this.snapshot();
  this.restoreTask=(async()=>{
   try{
    const creds=this.vault.load();
    await this.connect({...creds,environment:'production',remember:null});
    this.armed=false;
    this.log('RESTORED','Đã kết nối lại API Binance; Auto vẫn OFF');
   }catch(e){
    this.armed=false;this.error='Không thể khôi phục API đã lưu: '+e.message;
    this.log('API_RESTORE_FAILED',this.error);
   }
   return this.snapshot();
  })();
  try{return await this.restoreTask;}
  finally{this.restoreTask=null;}
 }
 // Only a previously verified OCC PROTECTED trade may have its orphaned
 // conditional orders removed. Any foreign order remains untouched and HALTED.
 async reconcileVerifiedClosedPosition({internalLock=false,auto=false}={}){
  this.assertNoPendingStepStop();
  const saved=new ProtectionCheckpoint(this.protectionPath).load();
  const managed=this.activeProtection||this.previousProtection||saved,entry=saved?.entry;
  if(!this.api||this.environment!=='production'||(this.armed&&!(auto&&internalLock))||(this.busy&&!internalLock)||
     this.pendingLimit||saved?.phase!=='PROTECTED'||saved.halted||saved.inFlight||
     !entry||entry.symbol!==this.symbol||!['LONG','SHORT'].includes(entry.side)||
     (managed?.entry?.clientPrefix!==entry.clientPrefix||String(managed?.entry?.orderId)!==String(entry.orderId)))
   throw Error(this.symbol+' · Chưa xác minh được checkpoint OCC để đối soát');
  const intent=readReversalIntent(this);
  const confirmed=intent?.phase==='PROTECTED'&&intent.clientId===entry.clientPrefix&&
    String(intent.orderId)===String(entry.orderId);
  const knownCancel=intent?.phase==='STALE_ALGO_CANCEL_SENDING'&&intent.oldClientId===entry.clientPrefix&&
    Array.isArray(saved.tps)&&[saved.stop,...saved.tps].some(leg=>leg?.id&&String(leg.id)===String(intent.removingAlgoId));
  const canClean=(confirmed||knownCancel)&&(intent.symbol==null||intent.symbol===this.symbol)&&
    saved.stop&&Array.isArray(saved.tps)&&saved.tps.length>0&&isEntryPrefix(this.symbol,entry.clientPrefix);
  if(!internalLock)this.busy=true;
  this.recoveryStatus='checking';this.lastRecoveryCheck=Date.now();
  try{
   if(!canClean){
    if(!internalLock)throw Error(this.symbol+' · Checkpoint/intent cần Đối soát cho mã này ('+(intent?.phase||'thiếu intent')+')');
    await verifyAlreadyClosedProtection(this,managed,intent);
    if(JSON.stringify(readReversalIntent(this))!==JSON.stringify(intent)||
       JSON.stringify(new ProtectionCheckpoint(this.protectionPath).load())!==JSON.stringify(saved))
     throw Error(this.symbol+' · Trạng thái OCC đã thay đổi trong lúc đối soát');
    this.clearClosedProtection(0);
    return true;
   }
   // Two independent signed account snapshots before any cancellation.
   for(let i=0;i<2;i++){
    const a=await custodyAccount(this,entry,await this.inspect());
    if(a.positionBTC!==0||a.positionSourcesAgree!==true||a.dualSidePosition!==false||a.openOrders!==0)
     throw Error(this.symbol+' còn vị thế hoặc lệnh thường; KHÔNG hủy SL/TP');
   }
   const expected=new Map();
   for(const x of [saved.stop,...saved.tps]){
    if(!recordedProtectionLeg(entry,x)||
       expected.has(String(x.id)))
     throw Error('ID Algo không khớp checkpoint OCC; không hủy');
    expected.set(String(x.id),x);
   }
   const algos=onlyWatchedEntriesRemoved(this,entry,await this.api.get('/fapi/v1/openAlgoOrders',{symbol:this.symbol}));
   if(!Array.isArray(algos))throw Error('Không đọc được SL/TP đang treo');
   const active=new Set(['NEW','ACCEPTED','PENDING_NEW']);
   const closeSide=entry.side==='LONG'?'SELL':'BUY';
   const toCancel=[];
   for(const algo of algos){
    const old=expected.get(String(algo.algoId));
    const isStop=old?.role==='SL';
    if(!old||algo.symbol!==this.symbol||algo.clientAlgoId!==old.clientId||
      algo.side!==closeSide||algo.positionSide!=='BOTH'||
      !active.has(String(algo.algoStatus))||
      (isStop?!matchesManagedStop(algo,old):
       (algo.orderType!=='TAKE_PROFIT_MARKET'||algo.reduceOnly!==true)))
     throw Error('Có SL/TP ngoài OCC hoặc trạng thái không rõ; không tự hủy');
    toCancel.push({...algo});
   }
   const stepped=this.config.stepStopEnabled||isSteppedStop(saved.stop)||intent.stepCleanup===true;
   const settled=knownCancel&&intent.stepCleanup===true?
    await this.resolveStepCleanupCancel(reversalProtection(this,managed),intent,algos,{allowRetry:internalLock,auto}):null;
   for(const algo of toCancel){
    if(String(algo.algoId)===settled)continue;
    // Re-verify FLAT before every delete, because Binance is the authority.
    const a=await custodyAccount(this,entry,await this.inspect());
    if(a.positionBTC!==0||a.positionSourcesAgree!==true||a.dualSidePosition!==false||a.openOrders!==0)
     throw Error('Vị thế mới xuất hiện trong lúc đối soát; dừng hủy SL/TP');
    this.recordCleanupCancel(entry,algo.algoId,stepped);
    await this.api.del('/fapi/v1/algoOrder',{symbol:this.symbol,algoId:algo.algoId});
    this.log('STALE_ALGO_CANCELLED','Đã yêu cầu hủy SL/TP cũ #'+algo.algoId+' khi '+this.symbol+' FLAT.');
   }
   const result=await custodyAccount(this,entry,await this.inspect());
   if(result.positionBTC!==0||result.positionSourcesAgree!==true||result.dualSidePosition!==false||result.openOrders!==0||result.openAlgos!==0)
    throw Error('Binance còn vị thế hoặc lệnh sau hủy; vẫn khóa an toàn');
   this.clearClosedProtection(toCancel.length);
   return true;
  }finally{if(!internalLock)this.busy=false;}
 }
 clearClosedProtection(cancelled){
  // Persist completion on the intent first. A restart between these writes
  // still has the original protected entry for read-only verification.
  this.saveIntent({phase:'CLEARED',at:Date.now()});
  new ProtectionCheckpoint(this.protectionPath).save({
   phase:'IDLE',entry:null,stop:null,tps:[],inFlight:null,halted:false
  });
  this.activeProtection=null;this.previousProtection=null;this.observeExistingOnly=false;this.halted=false;
  this.stepMonitorRecovery=null;
  this.error=null;this.recoveryStatus='recovered';this.lastRecoveryCheck=Date.now();
  this.log('STALE_ALGO_CLEARED','Binance xác nhận '+this.symbol+' FLAT, không còn lệnh. Đã hủy '+cancelled+' SL/TP trong lần đối soát này. AUTO '+(this.armed?'ON.':'vẫn OFF.'));
 }
 async reconcileClosedAfterReconnect(){
  if(this.hasPendingStepStop()){
   this.recoveryStatus='manual_required';
   this.error=this.symbol+' · Lần dời SL trước chưa xác minh xong. Chọn Đối soát để kiểm tra trên Binance.';
   return false;
  }
  if(this.pendingLimit)return false; // Explicit Binance reconciliation required.
  if(!this.api||this.armed||!this.halted||this.activeProtection)return false;
  this.recoveryStatus='checking';this.lastRecoveryCheck=Date.now();
  try{
   if(isReversalIntent(readReversalIntent(this)))await this.reconcileInterruptedReversal();
   else if(!await this.resumeOpenProtection())await this.reconcileVerifiedClosedPosition();
   return true;
  }catch(e){
   this.recoveryStatus='manual_required';
   this.error='Chưa thể tự đối soát: '+e.message;
   this.log('RECONCILE_REVIEW',this.error);
   return false;
  }
 }
 // Explicit recovery may cancel exactly verified, orphaned OCC protection.
 // It never replays an entry/close, bypasses an open position or enables AUTO.
 async reconcileInterruptedReversal({internalLock=false,auto=false}={}){
  this.assertNoPendingStepStop();
  if(!this.api||this.environment!=='production'||(this.armed&&!(auto&&internalLock))||this.pendingLimit||
     (this.busy&&!internalLock))throw Error('Tắt AUTO và đối soát LIMIT trước khi khôi phục đảo chiều '+this.symbol);
  if(!internalLock)this.busy=true;
  try{
   await finishReversalClose(this,this.activeProtection||this.previousProtection,
    readReversalIntent(this),{recovering:true});
   this.halted=false;this.error=null;
   this.recoveryStatus='recovered';this.lastRecoveryCheck=Date.now();
   const autoState=this.armed?'ON':'OFF';
   this.markReversal('RECOVERED_FLAT',{reason:'Đã dọn SL/TP cũ; AUTO '+autoState+', đã xử lý tín hiệu đảo chiều cũ'});
   this.log('REVERSE_RECOVERED','Đã đối soát lệnh đóng và dọn SL/TP '+this.symbol+'; AUTO '+autoState+'.');
   return this.snapshot();
  }finally{if(!internalLock)this.busy=false;}
 }
 async checkBinanceAndReconcile(){
  if(this.busy||this.connecting)throw Error('Đang kết nối hoặc xử lý lệnh; chưa thể đối soát');
  if(this.armed)throw Error('Nhấn OFF trước khi đối soát vị thế '+this.symbol);
  if(!this.api||!this.account)await this.restoreSavedConnection();
  // A restore yields to other routes. Recheck before taking one lock for
  // the entire explicit reconciliation, including all nested helpers.
  if(this.busy||this.connecting)throw Error('Đang kết nối hoặc xử lý lệnh; chưa thể đối soát '+this.symbol);
  if(this.armed)throw Error('Nhấn OFF trước khi đối soát vị thế '+this.symbol);
  if(!this.api||!this.account)throw Error(this.error||'Không kết nối được Binance API; nhập lại API Key hoặc thử lại');
  this.busy=true;
  this.stepMonitorRecovery=null;
  this.recoveryStatus='checking';this.lastRecoveryCheck=Date.now();
  try{
   if(hasContinuation(this)){await recoverContinuation(this);return this.snapshot();}
   if(this.hasPendingStepStop()){
    if(this.pendingLimit||isReversalIntent(readReversalIntent(this)))throw Error(this.symbol+' · Xung đột giữa SL và lệnh đang đối soát');
    await advanceStepStop(this,{recoverOnly:true,retryConfirmedCancel:true});
    this.assertNoPendingStepStop();
   }
   if(this.pendingLimit){
    await this.monitorPendingLimit({cancelNow:true,allowClosedPosition:true});
    if(!this.activeProtection)await this.reconcileFlat({internalLock:true});
    else throw Error('LIMIT '+this.symbol+' đã khớp và có STOP/TP; kiểm tra vị thế Binance trước khi bật lại AUTO');
   }else if(isReversalIntent(readReversalIntent(this)))
    await this.reconcileInterruptedReversal({internalLock:true});
   else if(this.previousProtection?.phase==='PROTECTED'||this.activeProtection||
           new ProtectionCheckpoint(this.protectionPath).load()?.phase==='PROTECTED'){
    if(!await this.resumeOpenProtection({internalLock:true}))
     await this.reconcileVerifiedClosedPosition({internalLock:true});
   }else await this.reconcileFlat({internalLock:true});
   if(this.symbol==='BTCUSDT')await this.refreshRealHistory({force:true});
   if(this.recoveryStatus!=='monitoring')this.recoveryStatus='recovered';
   this.lastRecoveryCheck=Date.now();
  }catch(e){
   this.halted=true;this.armed=false;
   this.recoveryStatus='manual_required';this.lastRecoveryCheck=Date.now();
   this.error='Chưa đối soát được: '+e.message;
   this.log('RECONCILE_BLOCKED',this.error);
   throw e;
  }finally{this.busy=false;}
  return this.snapshot();
 }

 forgetSavedCredentials(){
  if(this.armed||this.busy||this.pendingLimit)throw Error('Tắt Auto và hủy LIMIT trước khi xóa API');
  this.vault.delete();this.close();return this.snapshot();
 }
 async refreshAccountOverview(){
  if(!this.api||this.busy)return this.account;
  const [account,positions]=await Promise.all([
   this.api.get('/fapi/v2/account'),this.api.get('/fapi/v3/positionRisk',{symbol:this.symbol})]);
  if(!account||!Array.isArray(account.assets)||!Array.isArray(positions))throw Error('Không đọc được số dư/vị thế Binance');
  const usdt=account.assets.find(x=>x.asset==='USDT');
  if(!usdt)throw Error('Tài khoản Futures không có tài sản USDT');
  const btc=positions.find(x=>x.symbol===this.symbol&&x.positionSide==='BOTH');
  const numberOr=(a,b)=>Number.isFinite(Number(a))?Number(a):b;
  const wallet=numberOr(usdt.walletBalance,this.account?.walletUSDT??0);
  const unrealized=numberOr(account.totalUnrealizedProfit,numberOr(btc?.unRealizedProfit,0));
  this.account={...this.account,
   walletUSDT:wallet,availableUSDT:numberOr(usdt.availableBalance,0),
   totalWalletUSDT:numberOr(account.totalWalletBalance,wallet),
   equityUSDT:numberOr(account.totalMarginBalance,wallet+unrealized),
   unrealizedUSDT:unrealized,initialMarginUSDT:numberOr(account.totalInitialMargin,0),
   positionBTC:numberOr(btc?.positionAmt,0),entryPrice:numberOr(btc?.entryPrice,0),btcUnrealizedUSDT:numberOr(btc?.unRealizedProfit,0),
   markPrice:numberOr(btc?.markPrice,0)||null,
   liquidationPrice:numberOr(btc?.liquidationPrice,0)||null};
  this.lastAccountSync=Date.now();
  return this.account;
 }
 async applyExchangeLeverage({requestedLeverage,confirmation}={}){
  if(!this.api||this.environment!=='production')throw Error('Cần kết nối Binance Futures thật');
  if(this.armed||this.busy||this.halted||this.activeProtection||this.pendingLimit)
   throw Error('Tắt Auto và xử lý hết lệnh/vị thế BTC trước khi thay đòn bẩy');
  const requested=Number(requestedLeverage);
  if(confirmation!=='SYNC_'+this.symbol+'_LEVERAGE'||!Number.isInteger(requested)||
     requested!==this.config.leverage||requested<1||requested>20)
   throw Error('Cần xác nhận áp dụng đúng đòn bẩy đã lưu cho BTCUSDT');
  this.busy=true;
  try{
   const before=await this.inspect();
   if(!before.canTrade||before.dualSidePosition!==false||before.marginType!=='ISOLATED'||
      before.hasOtherPositions||before.positionBTC!==0||before.openOrders!==0||before.openAlgos!==0)
    throw Error('Không thể thay đòn bẩy khi còn vị thế/lệnh hoặc cấu hình tài khoản không phù hợp');
   if(before.leverage===requested){
    this.log('LEVERAGE_MATCH','Binance BTCUSDT đã ở '+requested+'x');
    this.error=null;return this.snapshot();
   }
   this.log('LEVERAGE_CHANGE_REQUEST','Yêu cầu thay BTCUSDT '+before.leverage+'x → '+requested+'x');
   // Never retry a leverage POST on unknown network outcome; inspect before further actions.
   const acknowledgement=await this.api.post('/fapi/v1/leverage',{symbol:this.symbol,leverage:requested});
   if(acknowledgement?.symbol!==this.symbol||Number(acknowledgement.leverage)!==requested)
    throw Error('Binance chưa xác nhận thay đòn bẩy BTCUSDT');
   const verified=await this.inspect();
   if(verified.leverage!==requested)
    throw Error('Binance chưa báo đòn bẩy mới khi đọc lại tài khoản BTCUSDT');
   this.log('LEVERAGE_APPLIED','Binance xác nhận BTCUSDT đã chuyển thành '+requested+'x');
   this.error=null;
   return this.snapshot();
  }catch(e){
   this.log('LEVERAGE_ERROR',e.message);
   this.error='Đổi đòn bẩy chưa được xác nhận: '+e.message;
   throw e;
  }finally{this.busy=false;}
 }
 // Attach only the current symbol's verified protection. Keep permission to
 // open or reverse a position separate (arm() performs its own preflight).
 async resumeOpenProtection({internalLock=false}={}){
  if(!this.canResumeManagedPosition())return false;
  if(this.armed||(this.busy&&!internalLock))throw Error(this.symbol+' đang xử lý, chưa thể khôi phục giám sát');
  if(!internalLock)this.busy=true;
  try{
   const account=await this.inspect();
   if(!account.positionSourcesAgree)throw Error(this.symbol+' · Khối lượng vị thế trên hai nguồn Binance chưa khớp');
   if(account.positionBTC===0)return false;
   const saved=await this.verifyManagedPositionForResume({monitorOnly:true,account});
   this.activeProtection=saved;this.previousProtection=null;this.observeExistingOnly=true;
   this.halted=false;this.error=null;this.recoveryStatus='monitoring';this.lastRecoveryCheck=Date.now();
   this.log('PROTECTION_RESUMED',this.symbol+' · Đã xác minh lệnh vào #'+saved.entry.orderId+' và SL/TP. Đang quản lý vị thế cũ; AUTO vẫn OFF.');
   return true;
  }finally{if(!internalLock)this.busy=false;}
 }
 canResumeManagedPosition(){
  if(this.hasPendingStepStop())return false;
  const saved=this.activeProtection||this.previousProtection;
  if(!saved?.entry||!saved?.stop||!Array.isArray(saved.tps)||!saved.tps.length||
     saved.inFlight||saved.halted||this.pendingLimit||
     (saved.phase&&saved.phase!=='PROTECTED'))return false;
  const intent=existsSync(this.intentPath)?
   JSON.parse(readFileSync(this.intentPath,'utf8')):null;
  return saved.entry.symbol===this.symbol&&isEntryPrefix(this.symbol,saved.entry.clientPrefix)&&
   intent?.phase==='PROTECTED'&&(intent.symbol==null||intent.symbol===this.symbol)&&intent.clientId===saved.entry.clientPrefix&&
   String(intent.orderId)===String(saved.entry.orderId);
 }
 async verifyManagedPositionForResume({monitorOnly=false,account=null}={}){
  if(!this.canResumeManagedPosition())throw Error('Không có OCC PROTECTED checkpoint hợp lệ để tiếp tục theo dõi');
  const {saved,entry,expected}=reversalProtection(this);
  const positive=v=>(typeof v==='number'||typeof v==='string')&&Number.isFinite(Number(v))&&Number(v)>0;
  const adopted=isPositionReference(entry);
  const a=await custodyAccount(this,entry,account??await this.inspect()),qty=Math.abs(a.positionBTC),side=a.positionBTC>0?'LONG':'SHORT';
  if(!a.canTrade||a.positionSourcesAgree!==true||a.dualSidePosition!==false||(!adopted&&(a.marginType!=='ISOLATED'||
     a.leverage!==this.config.leverage||(!monitorOnly&&a.hasOtherPositions)))||a.openOrders!==0||
     !(qty>0)||side!==entry.side||(!adopted&&this.config.side!=='BOTH'&&this.config.side!==side)||
     !positive(a.entryPrice)||!positive(entry.qty)||!positive(entry.entryPrice)||!positive(this.filters?.tickSize))
   throw Error('Vị thế Binance không khớp cấu hình OCC, hoặc còn lệnh thường/vị thế khác');
  const [order,rawAlgos]=await Promise.all([
   adopted?verifyAdoptedExposure(this,saved,a):this.api.get('/fapi/v1/order',{symbol:this.symbol,orderId:entry.orderId}),
   this.api.get('/fapi/v1/openAlgoOrders',{symbol:this.symbol})
  ]);
  const algos=onlyWatchedEntriesRemoved(this,entry,rawAlgos);
  const tick=this.filters.tickSize;
  if(!adopted&&(order?.symbol!==this.symbol||String(order.orderId)!==String(entry.orderId)||
     order.clientOrderId!==entry.clientPrefix||order.status!=='FILLED'||
     !['MARKET','LIMIT'].includes(order.type)||order.positionSide!=='BOTH'||
     order.side!==(side==='LONG'?'BUY':'SELL')||
     [order.reduceOnly,order.closePosition].some(v=>v===true||v==='true')||
     !positive(order.executedQty)||Number(order.executedQty)<qty-1e-8||
     (order.origQty!=null&&Number(order.origQty)!==Number(entry.qty))||
     Math.abs(Number(order.executedQty)-Number(entry.qty))>1e-8||
     !positive(order.avgPrice)||
     Math.abs(Number(order.avgPrice)-a.entryPrice)>tick||
     Math.abs(Number(entry.entryPrice)-a.entryPrice)>tick))
   throw Error('Không xác minh được Entry OCC duy nhất, khối lượng hoặc giá vào thực tế trên Binance');
  if(!Array.isArray(algos)||algos.length!==a.openAlgos||algos.length===0)
   throw Error('Không xác minh được danh sách SL/TP Binance');
  const openIds=new Set();
  const active=new Set(['NEW','ACCEPTED','PENDING_NEW']),closeSide=side==='LONG'?'SELL':'BUY';
  let foundStop=false,tpQty=0;
  for(const o of algos){
   const savedOrder=expected.get(String(o?.algoId));
   if(o?.symbol!==this.symbol||!savedOrder||openIds.has(String(o.algoId))||o.clientAlgoId!==savedOrder.clientId||
      o.positionSide!=='BOTH'||o.side!==closeSide||
      !active.has(String(o.algoStatus))||
      (o.workingType&&o.workingType!=='CONTRACT_PRICE')||
      !positive(o.triggerPrice)||!positive(savedOrder.triggerPrice)||
      Number(o.triggerPrice)!==Number(savedOrder.triggerPrice))
    throw Error('Lệnh SL/TP Binance không trùng OCC Algo ID, trạng thái, giá hoặc chiều');
   openIds.add(String(o.algoId));
   if(savedOrder.role==='SL'){
    if(!matchesManagedStop(o,savedOrder,qty)||foundStop)
     throw Error('Không xác minh được STOP bảo vệ đủ vị thế OCC');
    foundStop=true;
   }else{
    if(o.orderType!=='TAKE_PROFIT_MARKET'||o.reduceOnly!==true||
       !positive(o.quantity)||!positive(savedOrder.qty)||Math.abs(Number(o.quantity)-Number(savedOrder.qty))>1e-8)
     throw Error('Không xác minh được TP reduceOnly OCC');
    tpQty+=Number(o.quantity);
   }
  }
  if(!foundStop||Math.abs(tpQty-qty)>1e-8)
   throw Error('SL hoặc tổng TP còn chờ không phủ đúng vị thế BTC trên Binance');
  if(monitorOnly||this.previousProtection)await verifyOfflineTakeProfits(this,openIds);
  return saved;
 }
 async arm(acceptance,marketPrice,{symbolScoped=false,assertCurrent=()=>{}}={}){
  this.assertNoPendingStepStop();
  if(!this.api)throw Error('Kết nối API trên trang Binance trước');
  if(this.environment!=='production')throw Error('Chỉ sử dụng Binance Futures thật');
  if(acceptance!=='CHAP NHAN BTC FUTURES')throw Error('Chưa xác nhận giao dịch tiền thật');
  if(this.armed)throw Error('AUTO đã bật');
  if(this.busy||this.connecting||this.pendingLimit)
   throw Error(this.error||'OCC đang xử lý hoặc còn LIMIT chưa đối soát');
  const requestedEpoch=this.armEpoch,requestedAPI=this.api;
  const assertArmCurrent=()=>{
   assertCurrent();
   if(this.armEpoch!==requestedEpoch)throw Error('AUTO đã được tắt trong lúc kiểm tra');
   if(this.api!==requestedAPI)throw Error(this.symbol+' · Kết nối Binance đã đổi trong lúc kiểm tra AUTO.');
  };
  this.busy=true;
  try{
   if(this.canResumeManagedPosition()){
    const account=await this.inspect();
    if(account.hasOtherPositions)throw Error('Có vị thế khác chưa xác minh trên Binance; chưa bật AUTO');
    let saved;
    try{saved=await this.verifyManagedPositionForResume({account});}
    catch(e){
     this.halted=true;this.error=e.message;this.recoveryStatus='manual_required';
     throw e;
    }
    assertArmCurrent();
    this.activeProtection=saved;this.previousProtection=null;
    this.observeExistingOnly=true;this.armed=true;this.armEpoch++;this.halted=false;this.error=null;
    this.recoveryStatus='monitoring';
    this.log(this.config.reverseOnSignal?'AUTO_REVERSE_RESUMED':'AUTO_OBSERVE_EXISTING',
     'OCC Entry '+saved.entry.orderId+
     (this.config.reverseOnSignal?
      ': giám sát SL/TP và ĐẢO MARKET khi OCC xác nhận tín hiệu ngược; không mở lệnh trùng.':
      ': giữ vị thế hiện tại đến SL/TP; chờ tín hiệu mới sau FLAT.'));
    return this.snapshot();
   }
   if(this.halted||this.activeProtection||this.previousProtection)
    throw Error(this.error||'OCC có vị thế/chốt bảo vệ chưa đối soát; không bật Auto');
   const a=await this.inspect();
   assertArmCurrent();
   if(a.symbol!==this.symbol||a.positionSourcesAgree!==true)
    throw Error(this.symbol+' · Vị thế trên tài khoản và positionRisk chưa khớp.');
   if(!a.canTrade)throw Error(this.symbol+' · Binance chưa xác nhận quyền giao dịch Futures.');
   if(a.dualSidePosition!==false)throw Error(this.symbol+' · Binance đang ở Hedge, OCC cần chế độ One-way.');
   if(!symbolScoped&&a.hasOtherPositions)throw Error(this.symbol+' · Còn vị thế khác chưa được OCC xác minh.');
   if(a.positionBTC!==0||a.accountPositionBTC!==0)throw Error(this.symbol+' · Còn vị thế trên Binance cần tiếp nhận hoặc đối soát.');
   if(a.hasUnknownOrders||a.openOrders!==0||a.openAlgos!==0)
    throw Error(this.symbol+' · Còn lệnh thường hoặc SL/TP cần đối soát.');
   if(a.marginType!=='ISOLATED')
    throw Error(this.symbol+' · Ký quỹ Binance đang là '+a.marginType+', cần ISOLATED.');
   if(a.leverage!==this.config.leverage)
    throw Error(this.symbol+' · Binance đang '+a.leverage+'x, cần đúng đòn bẩy '+this.config.leverage+'x đã lưu.');
   const sizing=this.sizingPreview(this.config,marketPrice);
   if(sizing.status!=='valid')throw Error('Chưa thể bật AUTO: '+sizing.message);
   assertArmCurrent();
   this.observeExistingOnly=false;
   this.armed=true;this.armEpoch++;this.recoveryStatus='idle';
   this.log('AUTO_ON','BẬT AUTO TIỀN THẬT, chờ tín hiệu '+this.symbol);return this.snapshot();
  }finally{this.busy=false;}
 }
 disarm(){this.autoEnableRequest=null;this.armed=false;this.armEpoch++;this.log('AUTO_OFF','Không mở lệnh mới; giữ lệnh SL/TP đã đặt trên Futures thật');return this.snapshot();}
 close(){
  if(this.busy||this.connecting)throw Error('OCC đang kết nối hoặc xử lý '+this.symbol+'; chưa thể ngắt API');
  if(this.pendingLimit)throw Error('Còn LIMIT Binance đang chờ; hủy trước khi ngắt API');
  this.disarm();
  if(this.activeProtection){
   this.previousProtection=this.activeProtection;this.activeProtection=null;
   this.observeExistingOnly=false;this.stepMonitorRecovery=null;this.halted=true;
  }
  this.api?.close();this.api=null;this.account=null;this.recoveryStatus='idle';
 }
 // On failed exchange-side STOP, reduce-only MARKET can close this symbol's verified unprotected position.
 // Never retry an ambiguous order and never submit opposite-opening quantity.
 async emergencyCloseIfUnprotected(){
  this.assertNoPendingStepStop();
  if(!this.api||this.environment!=='production')return;
  if(this.emergencyCloseTask)return this.emergencyCloseTask;
  const task=(async()=>{
   const symbol=this.symbol,api=this.api;
   const readIntent=()=>existsSync(this.intentPath)?JSON.parse(readFileSync(this.intentPath,'utf8')):null;
   const intent=readIntent();
   const pendingPhases=['LIMIT_SENDING','LIMIT_PENDING','LIMIT_CANCEL_SENDING','LIMIT_PARTIAL_CLOSE_SENDING'];
   const assertNoPendingEntry=()=>{
    if(this.pendingLimit||this.limitCancelUncertain||pendingPhases.includes(readIntent()?.phase))
     throw Error('LIMIT '+symbol+' chưa đối soát; phải xác nhận lệnh không còn khớp trước khi xác nhận FLAT hoặc đóng khẩn cấp');
   };
   assertNoPendingEntry();
   if(intent?.closeId||['EMERGENCY_CLOSE_SENDING','EMERGENCY_CLOSED'].includes(intent?.phase))
    throw Error('Emergency close '+symbol+' đã được gửi; phải đối soát, không gửi MARKET lần hai');
   if(!intent?.clientId)throw Error('Missing recorded '+symbol+' entry client ID');
   const amount=row=>{
    const raw=row?.positionAmt;
    if(row?.symbol!==symbol||row.positionSide!=='BOTH'||
       !['string','number'].includes(typeof raw)||String(raw).trim()===''||!Number.isFinite(Number(raw)))
     throw Error('Cannot verify '+symbol+' One-way position amount');
    return Number(raw);
   };
   const readPosition=async()=>{
    const rows=await api.get('/fapi/v3/positionRisk',{symbol});
    if(!Array.isArray(rows)||rows.length>1||rows.some(row=>row?.symbol!==symbol||row.positionSide!=='BOTH'))
     throw Error('Cannot verify scoped '+symbol+' One-way position');
    if(rows.length===1)return amount(rows[0]);
    // V3 may omit flat symbols, but absence alone is not a flat proof after
    // a failed entry/protection operation. Require an independent signed row.
    const account=await api.get('/fapi/v2/account');
    const matches=Array.isArray(account?.positions)?account.positions.filter(row=>row?.symbol===symbol):[];
    if(matches.length!==1||amount(matches[0])!==0)
     throw Error('Empty V3 response does not confirm '+symbol+' FLAT against the signed account');
    return 0;
   };
   const assertNoOpenEntries=async()=>{
    const rows=await api.get('/fapi/v1/openOrders',{symbol});
    if(!Array.isArray(rows)||rows.some(row=>row?.symbol!==symbol)||rows.length)
     throw Error('Cannot confirm '+symbol+' has no working entry orders; reconcile before emergency close');
   };
   const amt=await readPosition();
   const ownEntry=await api.get('/fapi/v1/order',{symbol,origClientOrderId:intent.clientId});
   if(ownEntry?.symbol!==symbol||ownEntry.clientOrderId!==intent.clientId||ownEntry.positionSide!=='BOTH'||
      (intent.orderId!=null&&String(ownEntry.orderId)!==String(intent.orderId))||
      !['BUY','SELL'].includes(ownEntry.side)||!Number.isFinite(Number(ownEntry.executedQty))||Number(ownEntry.executedQty)<0)
    throw Error('Cannot prove '+symbol+' belongs to the recorded OCC entry; manual review required');
   if(!['FILLED','CANCELED','EXPIRED','EXPIRED_IN_MATCH'].includes(ownEntry.status))
    throw Error('OCC entry '+symbol+' chưa kết thúc; không đóng khẩn cấp khi lệnh vẫn có thể khớp thêm');
   await assertNoOpenEntries();
   assertNoPendingEntry();
   if(amt===0){
    if(await readPosition()!==0)throw Error(symbol+' position changed during FLAT verification');
    this.log('EMERGENCY_FLAT','Binance xác nhận '+symbol+' hiện không có vị thế; vẫn giữ khóa để đối soát');
    return;
   }
   if(ownEntry.side!==(amt>0?'BUY':'SELL')||!(Number(ownEntry.executedQty)>0)||
      Math.abs(amt)>Number(ownEntry.executedQty)+1e-9)
    throw Error('Cannot prove this '+symbol+' position belongs to OCC entry; manual review required');
   const orders=await api.get('/fapi/v1/openAlgoOrders',{symbol});
   if(!Array.isArray(orders)||orders.some(order=>order?.symbol!==symbol))
    throw Error('Cannot verify exchange stop for '+symbol);
   const managed=[this.activeProtection,this.previousProtection].find(p=>
    p?.entry?.symbol===symbol&&p.entry.clientPrefix===intent.clientId);
   const stopIds=new Set([intent.clientId+'-SL',managed?.stop?.clientId].filter(Boolean));
   const stop=orders.find(order=>stopIds.has(order.clientAlgoId)&&
    ['NEW','ACCEPTED','PENDING_NEW'].includes(order.algoStatus)&&
    (order.orderType||order.type)==='STOP_MARKET'&&order.positionSide==='BOTH'&&
    order.side===(amt>0?'SELL':'BUY')&&
    ((managed?.stop&&order.clientAlgoId===managed.stop.clientId&&isSteppedStop(managed.stop))?
     (recordedProtectionLeg(managed.entry,managed.stop)&&matchesManagedStop(order,managed.stop,Math.abs(amt))):
     (order.closePosition===true||order.closePosition==='true'))&&
    Number.isFinite(Number(order.triggerPrice))&&Number(order.triggerPrice)>0);
   if(stop){
    if(managed?.stop?.clientId===stop.clientAlgoId&&managed.stop.id!=null&&String(managed.stop.id)!==String(stop.algoId))
     throw Error('Active '+symbol+' STOP differs from the recorded Algo ID; manual review required');
    this.log('STOP_STILL_ACTIVE','Đã xác minh SL '+symbol+' đang có trên sàn; không đóng cưỡng bức');return;
   }
   const step=Number(this.filters?.stepSize),minQty=Number(this.filters?.minQty);
   if(!(step>0)||!(minQty>0))throw Error('Missing '+symbol+' exchange quantity filters');
   const qty=floorStep(Math.abs(amt),step);
   if(qty<minQty||Math.abs(qty-Math.abs(amt))>Math.max(1e-9,Math.abs(amt)*1e-9))
    throw Error(symbol+' remaining quantity cannot be fully reduced on its exchange step; manual action required');
   if(await readPosition()!==amt)throw Error(symbol+' position changed before emergency close');
   assertNoPendingEntry();
   const latest=readIntent();
   if(latest?.clientId!==intent.clientId||latest?.closeId)
    throw Error('Emergency close '+symbol+' intent changed; reconcile before sending');
   const closeId=(symbol==='BTCUSDT'?'OCCBTC-':'OCCM-')+randomBytes(7).toString('hex');
   this.saveIntent({...intent,phase:'EMERGENCY_CLOSE_SENDING',closeId,qty,at:Date.now()});
   const result=await api.post('/fapi/v1/order',{symbol,positionSide:'BOTH',
    side:amt>0?'SELL':'BUY',type:'MARKET',reduceOnly:'true',quantity:String(qty),
    newClientOrderId:closeId,newOrderRespType:'RESULT'});
   if(!result?.orderId)throw Error('Emergency close response unknown');
   if(await readPosition()!==0||await readPosition()!==0)
    throw Error('Emergency close '+symbol+' not verified FLAT');
   await assertNoOpenEntries();
   this.saveIntent({...intent,phase:'EMERGENCY_CLOSED',closeId,closeOrderId:String(result.orderId),qty,at:Date.now()});
   try{this.registerRealOrder({orderId:result.orderId,groupId:intent.clientId,clientId:closeId,role:'CLOSE',side:amt>0?'SELL':'BUY'});}
   catch(e){this.log('HISTORY_ERROR','Chưa lưu được lệnh đóng khẩn cấp '+symbol+' · '+e.message);}
   this.log('EMERGENCY_CLOSED','Đã xác minh giảm vị thế '+symbol+' về 0; vẫn giữ khóa để đối soát');
  })();
  this.emergencyCloseTask=task;
  try{return await task;}finally{if(this.emergencyCloseTask===task)this.emergencyCloseTask=null;}
 }
 // Explicit operator-only exit. Never open an opposite position or retry
 // a MARKET close whose Binance outcome is unknown. Position/Algo readbacks
 // must be confirmed against the OCC checkpoint on every transition.
 async manualMarketExit({role,confirmation,expectedEntryOrderId,expectedRemainingBTC}={}){
  this.assertNoPendingStepStop();
  if(this.stepMonitorRecovery)throw Error(this.symbol+' · Đang đối soát SL; chưa thể chốt tay');
  if(!['TP1','TP2','TP3','ALL'].includes(role))
   throw Error('Chỉ hỗ trợ TP1, TP2, TP3 hoặc Đóng toàn bộ');
  if(confirmation!=='XAC NHAN '+role+' '+this.symbol)
   throw Error('Chưa xác nhận thao tác MARKET tiền thật');
  if(!this.api||!this.account||this.environment!=='production')
   throw Error('Chưa có kết nối Binance Futures thật');
  if(this.busy)throw Error('Bot đang gửi/đối soát lệnh; không thể thao tác cùng lúc');
  if(!Number.isFinite(Number(expectedRemainingBTC))||Number(expectedRemainingBTC)<=0||
      !expectedEntryOrderId)throw Error('Thiếu thông tin vị thế mới nhất; hãy tải lại trạng thái');
  const managed=this.activeProtection||this.previousProtection;
  const intent=existsSync(this.intentPath)?JSON.parse(readFileSync(this.intentPath,'utf8')):null;
  if(!managed?.entry||intent?.phase!=='PROTECTED'||
     (this.halted&&!this.activeProtection&&this.previousProtection?.phase!=='PROTECTED'))
   throw Error('Vị thế chưa được OCC xác minh PROTECTED; cần đối soát Binance trước');
  this.busy=true;
  let mutationStarted=false,checkingStep=false;
  try{
   const read=async()=>{
    const account=await this.inspect();
    const [algos,entryOrder]=await Promise.all([
     this.api.get('/fapi/v1/openAlgoOrders',{symbol:this.symbol}),
     managed.entry.adoption?verifyAdoptedExposure(this,managed,account):this.api.get('/fapi/v1/order',{symbol:this.symbol,orderId:managed.entry.orderId})
    ]);
    return {account,algos,entryOrder,verifiedAdoption:!!managed.entry.adoption};
   };
   const original=await read();
   const options={...original,managed,filters:this.filters,role,
    expectedRemainingBTC,expectedEntryOrderId};
   const pre=validateManagedExit(options);
   const originalAlgos=new Map(pre.active.map(x=>[String(x.algoId),x]));
   const closeId=(this.symbol==='BTCUSDT'?'OCCBTC-':'OCCM-')+randomBytes(7).toString('hex');
   if(role!=='ALL'){
    // Cancel selected TP BEFORE reducing the position. This avoids having
    // both the queued TP and the manual MARKET reducing BTC simultaneously.
    mutationStarted=true;
    this.saveIntent({phase:'MANUAL_TP_CANCEL_SENDING',oldClientId:managed.entry.clientPrefix,
     oldEntryId:String(managed.entry.orderId),role,closeId,
     removingAlgoId:String(pre.leg.id),quantity:pre.closeQty,at:Date.now()});
    await this.api.del('/fapi/v1/algoOrder',{symbol:this.symbol,algoId:pre.leg.id});
    const recheck=await read();
    const updated=validateManagedExit({...options,...recheck,role:'ALL'});
    if(Math.abs(updated.quantityBTC-pre.quantityBTC)>1e-9||!updated.stop||
       recheck.algos.some(x=>String(x.algoId)===String(pre.leg.id)))
     throw Error('TP chưa hủy hoặc BTC/SL thay đổi; không gửi MARKET');
    for(const [id] of originalAlgos){
     if(id===String(pre.leg.id))continue;
     if(!recheck.algos.some(x=>String(x.algoId)===id))
      throw Error('Một TP hoặc STOP khác đã thay đổi khi đang hủy; không gửi MARKET');
    }
   }
   // Persist the exact client order ID before POST; it can be investigated
   // by Binance origClientOrderId after a process crash.
   mutationStarted=true;
   this.saveIntent({phase:'MANUAL_MARKET_SENDING',oldClientId:managed.entry.clientPrefix,
    oldEntryId:String(managed.entry.orderId),role,closeId,quantity:pre.closeQty,at:Date.now()});
   const side=pre.side==='LONG'?'SELL':'BUY';
   const order=await this.api.post('/fapi/v1/order',{symbol:this.symbol,positionSide:'BOTH',
    side,type:'MARKET',reduceOnly:'true',quantity:String(pre.closeQty),
    newClientOrderId:closeId,newOrderRespType:'RESULT'});
   if(!order?.orderId||order.status!=='FILLED')throw Error('Binance chưa xác nhận MARKET FILLED');
   const verified=await this.api.get('/fapi/v1/order',{symbol:this.symbol,orderId:order.orderId});
   if(verified?.symbol!==this.symbol||String(verified.orderId)!==String(order.orderId)||
      verified.clientOrderId!==closeId||verified.side!==side||
      verified.status!=='FILLED'||verified.positionSide!=='BOTH'||
      !(verified.reduceOnly===true||verified.reduceOnly==='true')||
      Math.abs(Number(verified.executedQty)-pre.closeQty)>1e-9)
    throw Error('Không xác minh được lệnh đóng MARKET trên Binance');
   const after=await this.inspect();
   const expected=pre.remainingBTC*(pre.side==='LONG'?1:-1);
   if(Math.abs(after.positionBTC-expected)>1e-9||
      ((this.config.stepStopEnabled||isSteppedStop(managed.stop))&&!after.positionSourcesAgree))
    throw Error(this.symbol+' không khớp khối lượng còn lại sau MARKET; cần đối soát');
   // Registration is durable and idempotent; actual P&L is read from userTrades.
   this.registerRealOrder({orderId:order.orderId,groupId:managed.entry.clientPrefix,
    clientId:closeId,role:role==='ALL'?'CLOSE':role,side});
   if(pre.remainingBTC===0){
    const remaining=await this.api.get('/fapi/v1/openAlgoOrders',{symbol:this.symbol});
    if(!Array.isArray(remaining)||
       remaining.some(o=>!originalAlgos.has(String(o.algoId))||
        o.clientAlgoId!==originalAlgos.get(String(o.algoId))?.clientAlgoId))
     throw Error('Có lệnh mới/không rõ chủ sở hữu sau đóng toàn bộ; không tự hủy');
    for(const o of [...remaining]){
     if(this.config.stepStopEnabled||isSteppedStop(managed.stop)){
      const current=await this.inspect();
      if(!current.positionSourcesAgree||current.positionBTC!==0||current.openOrders)
       throw Error(this.symbol+' chưa xác minh FLAT trước khi hủy SL/TP');
     }
     this.saveIntent({phase:'MANUAL_ALGO_CLEARING',oldClientId:managed.entry.clientPrefix,
      role,closeId,removingAlgoId:String(o.algoId),at:Date.now()});
     await this.api.del('/fapi/v1/algoOrder',{symbol:this.symbol,algoId:o.algoId});
    }
    await verifyEmptySymbol(this);
    this.clearClosedProtection(remaining.length);
    this.log('MANUAL_EXIT_ALL','Đã đóng toàn bộ '+this.symbol+' bằng MARKET và dọn sạch SL/TP OCC.');
   }else{
    const live=await this.api.get('/fapi/v1/openAlgoOrders',{symbol:this.symbol});
    const ids=new Set(originalAlgos.keys());
    ids.delete(String(pre.leg?.id));
    if(!Array.isArray(live)||!live.some(o=>String(o.algoId)===String(managed.stop.id))||
      live.some(o=>!ids.has(String(o.algoId)))||
      [...ids].some(id=>!live.some(o=>String(o.algoId)===id)))
     throw Error('SL hoặc TP còn lại thay đổi bất ngờ; khóa để kiểm tra');
    const kept={...managed,phase:'PROTECTED',entry:managed.entry,stop:managed.stop,
     tps:managed.tps.filter(x=>x.role!==role),inFlight:null,halted:false};
    kept.stepStop={...managed.stepStop,manualFills:{...managed.stepStop?.manualFills,
     [role]:{leg:pre.leg,orderId:String(verified.orderId),clientId:closeId}}};
    new ProtectionCheckpoint(this.protectionPath).save(kept);
    this.saveIntent({phase:'PROTECTED',clientId:managed.entry.clientPrefix,
     orderId:String(managed.entry.orderId)});
    if(this.activeProtection)this.activeProtection=kept;
    if(this.previousProtection)this.previousProtection=kept;
    if(this.config.stepStopEnabled){checkingStep=true;await advanceStepStop(this);}
    this.error=null;
    this.log('MANUAL_TP','Đã chốt MARKET '+role+' '+pre.closeQty+' '+this.symbol+'; giữ STOP và TP chưa khớp.');
   }
   return {ok:true,role,closedBTC:pre.closeQty,remainingBTC:pre.remainingBTC,
    orderId:String(order.orderId),halted:this.halted,armed:this.armed};
  }catch(e){
   if(mutationStarted){
    this.halted=true;this.error='Chốt MARKET cần đối soát: '+e.message;
    if(checkingStep)this.rememberStepMonitorFailure(this.error);
    this.log('MANUAL_EXIT_HALTED',this.error+'; không tự thử lại lệnh.');
   }else this.log('MANUAL_EXIT_REJECTED',e.message);
   throw e;
  }finally{this.busy=false;}
 }
 // Reversal may close ONLY an OCC-owned, exchange-verified position.
 // The existing stop remains active until the reduceOnly close is confirmed FLAT.
 async reverseManagedPosition(signal){
  this.assertNoPendingStepStop();
  const managed=this.activeProtection;
  if(!managed?.entry||!managed?.stop||!Array.isArray(managed.tps))throw Error('Missing managed position checkpoint');
  const owned=reversalProtection(this,managed);
  const from=managed.entry.side,to=signal.side;
  if(from===to)return false;
  const a=await this.inspect(),amt=a.positionBTC;
  if(managed.entry.adoption)await verifyAdoptedExposure(this,managed,a);
  if(a.openOrders||a.hasOtherPositions||a.dualSidePosition!==false||
     a.marginType!=='ISOLATED'||a.leverage!==this.config.leverage)
   throw Error('Unmanaged orders, positions or Binance account config mismatch');
  if(!Number.isFinite(amt)||Math.sign(amt)!==(from==='LONG'?1:-1))
   throw Error('Exchange position no longer matches OCC managed side');
  const qty=floorStep(Math.abs(amt),this.filters.stepSize);
  if(qty<this.filters.minQty||Math.abs(qty-Math.abs(amt))>1e-9||
     qty>Number(managed.entry.qty)+1e-9)throw Error('Invalid remaining reduceOnly BTC quantity');
  const algo=verifyReversalAlgos(this,owned,await this.api.get('/fapi/v1/openAlgoOrders',{symbol:this.symbol}));
  const ids=new Set([managed.stop.id,...managed.tps.map(x=>x.id)].map(String));
  const statuses=new Set(['NEW','ACCEPTED','PENDING_NEW']);
  const active=algo.filter(x=>x?.symbol===this.symbol);
  if(active.some(o=>!ids.has(String(o.algoId))||!statuses.has(String(o.algoStatus))))
   throw Error('Unmanaged or unexpected Algo order; reversal blocked');
  const stop=active.find(o=>String(o.algoId)===String(managed.stop.id));
  if(!matchesManagedStop(stop,managed.stop,qty)||
     stop.side!==(from==='LONG'?'SELL':'BUY'))
   throw Error('Original OCC STOP is not verified on Binance');
  if(active.some(o=>o!==stop&&(o.orderType!=='TAKE_PROFIT_MARKET'||
    o.reduceOnly!==true||o.side!==stop.side)))
   throw Error('Original TP orders are not verified reduceOnly');
  const closeId=(this.symbol==='BTCUSDT'?'OCCBTC-':'OCCM-')+randomBytes(7).toString('hex');
  // Checkpoint BEFORE any network mutation; unknown close or cancel outcome halts.
  const closeIntent={phase:'REVERSE_CLOSE_SENDING',symbol:this.symbol,oldClientId:managed.entry.clientPrefix,
    oldEntryId:String(managed.entry.orderId),closeId,qty,fromSide:from,targetSide:to,barTime:signal.barTime,at:Date.now()};
  this.saveIntent(closeIntent);
  this.log('REVERSE_CLOSE','Đang đóng '+qty+' '+this.symbol+' '+from+' bằng reduceOnly trước khi đảo sang '+to);
  const ack=await this.api.post('/fapi/v1/order',{symbol:this.symbol,positionSide:'BOTH',
   side:from==='LONG'?'SELL':'BUY',type:'MARKET',reduceOnly:'true',quantity:String(qty),
   newClientOrderId:closeId,newOrderRespType:'RESULT'});
  if(!ack?.orderId||ack.status!=='FILLED')throw Error('Reduce-only close not confirmed FILLED');
  const confirmed={...closeIntent,phase:'REVERSE_CLOSE_FILLED',closeOrderId:String(ack.orderId),at:Date.now()};
  this.saveIntent(confirmed);
  // Optional SQLite writes must never strand an exchange-confirmed close.
  try{this.registerRealOrder({orderId:ack.orderId,groupId:managed.entry.clientPrefix,
   clientId:closeId,role:'REVERSE',side:from==='LONG'?'SELL':'BUY'});}
  catch(e){this.log('REVERSE_HISTORY_FAILED','Đã đóng '+from+
   ' nhưng chưa ghi được lịch sử: '+e.message);}
  return finishReversalClose(this,managed,confirmed);
 }
 // Previous position is already FLAT. Only signed READS are retried;
 // no second quote dependency and no blind retry of a submitted entry.
 async preflightReverseEntryAfterFlat({side,account,quotePrice}){
  for(let attempt=0;attempt<6;attempt++){
   if(!this.armed||!this.config.reverseOnSignal)
    throw Error('AUTO/đảo chiều đã OFF trước khi mở vị thế ngược');
   if(account.positionBTC!==0||account.accountPositionBTC!==0||account.positionSourcesAgree!==true||
      account.hasUnknownOrders||account.hasOtherPositions)
    throw Error('Trong lúc đợi ký quỹ, Binance không còn FLAT và sạch lệnh');
   try{
    const plan=draftProtectedOrder({side,account,filters:this.filters,quotePrice},this.config);
    return {account,plan};
   }catch(e){
    if(!/Insufficient available USDT/.test(String(e.message))||attempt===5)
     throw e;
    this.log('REVERSE_MARGIN_WAIT','Binance chưa giải phóng đủ availableBalance, lần '+(attempt+1)+'/6');
    await this.reverseSettleWait(200);
    account=await this.inspect(); // exchange READ ONLY
    if(account.positionBTC!==0||account.accountPositionBTC!==0||account.positionSourcesAgree!==true||
       account.hasUnknownOrders||account.hasOtherPositions)
     throw Error('Trong lúc đợi ký quỹ, Binance không còn FLAT và sạch lệnh');
   }
  }
  throw Error('Binance chưa giải phóng ký quỹ sau khi xác nhận FLAT');
 }
 async signal(signal,feedHealthy,quoteProvider=null,dispatchGuard=null){
  if(hasContinuation(this)){this.log('SIGNAL_SKIPPED','Chờ đối soát lần vào thêm');return;}
  if(this.hasPendingStepStop()){this.log('SIGNAL_SKIPPED','Chờ đối soát lần đổi SL trước khi mở hoặc đảo lệnh');return;}
  const blocked=!this.armed?'AUTO OFF':this.busy?'Bot đang xử lý':this.halted?'Khóa an toàn':this.adoptedEntries?'Đang quản lý lệnh chờ đã nhận từ Binance':this.pendingLimit?'LIMIT đang chờ':this.environment!=='production'?'Chưa kết nối production':!feedHealthy?'Feed chưa đồng bộ':!signal?.side?'Thiếu chiều tín hiệu':null;
  if(blocked){this.log('SIGNAL_SKIPPED',blocked,{side:signal?.side});return;}
  if(signal.kind==='CONTINUATION')return addContinuation(this,signal,quoteProvider,dispatchGuard);
  const existing=this.activeProtection;
  // Resuming a protected trade must not silently disable the explicit
  // reverseOnSignal toggle. Watch-only applies only when reverse is OFF.
  if(existing&&this.observeExistingOnly&&!this.config.reverseOnSignal){
   this.log('SIGNAL_IGNORED_EXISTING',
    'Giữ vị thế OCC cũ do đảo chiều OFF; không mở lệnh trùng trước khi FLAT.');
   return;
  }
  if(existing&&(!this.config.reverseOnSignal||existing.entry.side===signal.side||
   (this.config.side!=='BOTH'&&this.config.side!==signal.side))){
   this.log('SIGNAL_IGNORED_POSITION','Bỏ qua tín hiệu '+signal.side+': đảo chiều OFF, cùng chiều hoặc bị lọc.');
   return;
  }
this.busy=true;
const signalEpoch=this.armEpoch;
const guardFreshEntry=()=>{
 if(!this.armed||this.armEpoch!==signalEpoch)throw Error('AUTO đã đổi trạng thái trước khi gửi lệnh');
 if(typeof dispatchGuard==='function')dispatchGuard();
};
let reverseAttempted=false,reverseCompleted=false,entrySubmissionPossible=false;
let reversedFlatAccount=null,preparedReversePrice=null;
try{
 // Check a fresh executable BTC price BEFORE closing the managed position.
 // If the feed is stale, keep its exchange-side STOP/TP untouched.
 const liveQuote=async()=>{
  if(typeof quoteProvider==='function'){
   const q=quoteProvider(),age=Date.now()-Number(q?.lastReceivedAt);
   if(q?.symbol!==this.symbol||q?.live!==true||
      !Number.isFinite(q?.lastPrice)||q.lastPrice<=0||
      !Number.isFinite(age)||age< -3000||age>5000)
    throw Error('Giá Binance aggTrade đã quá hạn; chưa được đảo vị thế OCC');
   return q.lastPrice;
  }
  const q=await this.api.get('/fapi/v1/ticker/price',{symbol:this.symbol});
  const price=Number(q?.price);
  if(!(price>0))throw Error('Giá Binance không hợp lệ; giữ nguyên vị thế OCC');
  return price;
 };
 if(existing){
  // Complete quote/lot/collateral validation BEFORE reduceOnly closes LONG.
  const quote=await liveQuote();
  const indicative=previewLiveSizing(this.config,this.filters,quote,this.config.marginUSDT);
  if(indicative.status!=='valid')
   throw Error('Giữ vị thế cũ: không đủ lô BTC cho chiều ngược: '+indicative.message);
  const before=await this.inspect();
  const reserve=Math.min(Number(before.equityUSDT),
   Number(before.walletUSDT)+Number(before.btcUnrealizedUSDT));
  const buffer=Math.max(1,this.config.marginUSDT*.01);
  if(!before.canTrade||before.dualSidePosition!==false||
   before.marginType!=='ISOLATED'||before.leverage!==this.config.leverage||
   before.hasOtherPositions||before.openOrders!==0||
   !Number.isFinite(reserve)||reserve<this.config.marginUSDT+buffer)
   throw Error('Giữ vị thế cũ: không đủ tài sản ký quỹ dự kiến cho chiều ngược');
  preparedReversePrice=quote;
  this.markReversal('PREFLIGHT_OK',{fromSide:existing.entry.side,
   targetSide:signal.side,barTime:signal.barTime,preflightPrice:quote,
   plannedQty:indicative.quantityBTC,reason:null});
 }
 if(existing){
  guardFreshEntry();
  reverseAttempted=true;
  this.markReversal('CLOSE_SENDING');
  const closed=await this.reverseManagedPosition(signal);
  if(!closed)return;
  reverseCompleted=true;reversedFlatAccount=closed;
  this.markReversal('FLAT_CONFIRMED');
  if(!this.armed||!this.config.reverseOnSignal){
   this.markReversal('CANCELLED_BY_OPERATOR',{reason:'AUTO/đảo chiều đã OFF sau khi đóng'});
   this.log('REVERSE_STOPPED','Đã đóng vị thế cũ nhưng Auto/đảo chiều đã OFF; không mở vị thế mới.');
   return;
  }
 }
 // Do not request a second potentially stale aggTrade after closing LONG.
 // Reverse reuses the price preflighted before closing, with post-close
 // Binance balance settlement reconciled only through read-only calls.
 let quotePrice=reverseCompleted?preparedReversePrice:null;
 if(!reverseCompleted&&this.config.entryMode==='LIMIT_PULLBACK'){
  const a=await this.inspect();
  quotePrice=await liveQuote();
  await this.submitLimit(signal,a,quotePrice,guardFreshEntry);
  return;
 }
 let plan;
 if(reverseCompleted){
  const verified=await this.preflightReverseEntryAfterFlat({
   side:signal.side,account:reversedFlatAccount,quotePrice});
  plan=verified.plan;
  this.markReversal('ENTRY_READY',{plannedQty:plan.qtyBTC});
  this.log('REVERSE_ENTRY_MARKET','Vị thế cũ FLAT, mở '+signal.side+
   ' MARKET '+plan.qtyBTC+' BTC (ENTRY thông thường: '+this.config.entryMode+')');
 }else{
  const a=await this.inspect();
  quotePrice=await liveQuote();
  plan=draftProtectedOrder({side:signal.side,account:a,filters:this.filters,quotePrice},this.config);
  guardFreshEntry();
 }
 if(reverseCompleted&&(!this.armed||this.armEpoch!==signalEpoch)){
  this.markReversal('CANCELLED_BY_OPERATOR',{reason:'AUTO đã đổi trạng thái khi đợi đối soát FLAT'});
  this.log('REVERSE_STOPPED','Vị thế cũ đã FLAT; AUTO đổi trạng thái, không mở vị thế mới.');
  return;
 }
const clientId=(this.symbol==='BTCUSDT'?'OCCBTC-':'OCCM-')+randomBytes(7).toString('hex');
// From this point an entry might be sent; unknown outcomes require a safety halt.
entrySubmissionPossible=true;
if(reverseCompleted)this.markReversal('ENTRY_SENDING');
const sending={phase:'ENTRY_SENDING',clientId,side:signal.side,qty:plan.qtyBTC,protectionSettings:this.config,barTime:signal.barTime};
this.saveIntent(sending);
const sentAt=Date.now(),signalTime=Number(signal.time);
this.lastEntryTiming={barTime:signal.barTime,
 signalTime:Number.isFinite(signalTime)?signalTime:null,
 signalObservedAt:Number(signal.observedAt)||null,sentAt,ackAt:null,
 signalToSendMs:Number.isFinite(signalTime)?Math.max(0,sentAt-signalTime):null,
 exchangeAckMs:null};
this.log('ENTRY_SENDING','Gửi MARKET '+signal.side+' '+plan.qtyBTC+' '+this.symbol,{side:signal.side,orderType:'MARKET',quantity:plan.qtyBTC,price:quotePrice,clientId});
this.log('ENTRY_REQUEST_TIMING','M15 '+new Date(signal.barTime).toISOString()+
 ' · sau mở nến '+this.lastEntryTiming.signalToSendMs+' ms (gồm kiểm tra Binance)');
   const response=await this.api.post('/fapi/v1/order',{symbol:this.symbol,
    side:signal.side==='LONG'?'BUY':'SELL',positionSide:'BOTH',type:'MARKET',
    quantity:String(plan.qtyBTC),newClientOrderId:clientId,newOrderRespType:'RESULT'}).catch(error=>{
     if(/Binance POST \/fapi\/v1\/order HTTP 4\d\d \(code -(?:1111|2019|2022|4003|4004|4005|4023|4164)\)/.test(error.message))
      this.saveIntent({...sending,rejected:true,rejectedAt:this.api.exchangeNow()});
     throw error;
    });
   if(!response?.orderId)throw Error('Binance không xác nhận orderId Entry');
   this.log('ENTRY_ACK','Binance trả Order ID; ACK chưa đồng nghĩa khớp đủ',{orderId:String(response.orderId),clientId,status:String(response.status||'UNKNOWN'),executedQty:Number(response.executedQty),orderType:'MARKET'});
   const ackAt=Date.now();
   this.lastEntryTiming.ackAt=ackAt;
   this.lastEntryTiming.exchangeAckMs=Math.max(0,ackAt-sentAt);
   this.log('ENTRY_ACK_TIMING','Binance ACK sau '+this.lastEntryTiming.exchangeAckMs+
    ' ms · tổng sau mở nến '+(this.lastEntryTiming.signalToSendMs+
      this.lastEntryTiming.exchangeAckMs)+' ms');
   this.saveIntent({phase:'ENTRY_ACK',clientId,orderId:String(response.orderId),side:signal.side,qty:plan.qtyBTC,protectionSettings:this.config});
   if(reverseCompleted)this.markReversal('ENTRY_ACK',{newOrderId:String(response.orderId)});
   // A broken history database must NEVER prevent submitting the STOP.
   const coordinator=new ProtectionCoordinator({symbol:this.symbol,api:this.api,
    checkpoint:new ProtectionCheckpoint(this.protectionPath),settings:this.config,
    notify:note=>this.log('CRITICAL',note.reason)});
   const result=await coordinator.protectConfirmedEntry({entryOrderId:response.orderId,side:signal.side,
    stepSize:this.filters.stepSize,tickSize:this.filters.tickSize,clientPrefix:clientId});
   this.saveIntent({phase:'PROTECTED',clientId,orderId:String(response.orderId)});
   this.activeProtection=result; // No new signal while a position is managed.
   if(reverseCompleted)this.markReversal('PROTECTED',{newOrderId:String(response.orderId),reason:null});
   try{this.registerRealOrder({orderId:response.orderId,groupId:clientId,clientId,
    role:'ENTRY',side:signal.side==='LONG'?'BUY':'SELL'});}
   catch(e){this.log('HISTORY_FAILED','Entry đã bảo vệ nhưng chưa ghi lịch sử: '+e.message);}
this.error=null;
this.log('PROTECTED','Entry đã xác minh và có SL/TP trên Binance; chờ vị thế đóng',{orderId:String(response.orderId),clientId,side:signal.side,orderType:'MARKET'});
this.recordVerifiedSignal({orderId:response.orderId,clientId,signal});
this.notifySquareProtected(result);
}catch(e){
 if(reverseAttempted)this.markReversal('FAILED',{reason:String(e.message||e).slice(0,240),
  failedAfterFlat:reverseCompleted});
 if(reverseAttempted&&!reverseCompleted){
  // Unknown close/cancel outcomes: never retry or send an opposite-opening order.
  this.halted=true;this.error='Đảo chiều chưa được xác nhận: '+e.message;
  this.log('REVERSE_HALTED',this.error+' — kiểm tra vị thế và SL/TP trên Binance.');
 }else if(reverseCompleted&&!entrySubmissionPossible&&!this.limitSubmissionStarted){
  // Old position is confirmed flat, but a new entry preflight failed.
  this.halted=true;this.error='Đã đóng lệnh cũ nhưng không thể mở chiều mới: '+e.message;
  this.log('REVERSE_HALTED',this.error);
 }else if(!entrySubmissionPossible&&!this.limitSubmissionStarted){
  // No entry was sent: transient preflight/quote errors must not toggle Auto OFF.
  this.error='Bỏ qua tín hiệu trước khi đặt lệnh: '+e.message;
  this.log('SIGNAL_SKIPPED','Auto vẫn ON, chưa đặt lệnh: '+e.message);
 }else{
  // Keep the switch ON but fail closed until manual OFF + reconciliation.
  this.halted=true;this.error=e.message;
  this.log('HALTED','Auto vẫn ON nhưng khóa giao dịch để kiểm tra Binance: '+e.message);
  if(this.pendingLimit){
   // A resting LIMIT can fill after a flat position snapshot. Reconcile its
   // exact identity first; never stop watching it merely because Entry is halted.
   this.armed=false;this.armEpoch++;
   this.log('LIMIT_RECOVERY','Đã khóa Entry mới; đối soát LIMIT '+this.symbol+' để hủy phần chờ hoặc bảo vệ phần đã khớp',
    {orderId:this.pendingLimit.orderId,clientId:this.pendingLimit.clientId,reason:e.message});
   try{await this.monitorPendingLimit({cancelNow:true});}
   catch(recovery){this.log('CRITICAL','LIMIT còn cần đối soát; tiếp tục kiểm tra trạng thái, không gửi Entry trùng: '+recovery.message);}
  }else{
   try{await this.emergencyCloseIfUnprotected();}
   catch(recovery){this.log('CRITICAL','Không thể xác nhận đóng vị thế thiếu SL: '+recovery.message);}
  }
  this.error+=' — Kiểm tra '+this.symbol+' và SL/TP trực tiếp trên Binance.';
 }
  }finally{this.limitSubmissionStarted=false;this.busy=false;}
 } 
 recordCleanupCancel(entry,id,stepped){
  const step=stepped?{stepCleanup:true,symbol:this.symbol,oldEntryId:String(entry.orderId),
   exchangeSentAt:this.api.exchangeNow()}:{};
  this.saveIntent({phase:'STALE_ALGO_CANCEL_SENDING',oldClientId:entry.clientPrefix,
   removingAlgoId:String(id),at:Date.now(),...step});
 }
 async resolveStepCleanupCancel(owned,prior,open,{allowRetry,auto=false}){
  const {api,symbol}=this,id=String(prior.removingAlgoId),leg=owned.expected.get(id);
  if(prior.oldClientId!==owned.entry.clientPrefix||!leg||
     (prior.stepCleanup&&(prior.symbol!==symbol||prior.oldEntryId!==String(owned.entry.orderId))))
   throw Error('Intent hủy SL/TP không khớp checkpoint hiện tại');
  const exact=()=>api.get('/fapi/v1/algoOrder',{symbol,algoId:id});
  let row=await exact(),listed=open.find(o=>String(o.algoId)===id);
  if(listed){
   const verifyActive=order=>{
    verifyReversalAlgos(this,owned,[order]);
    if(String(order.algoId)!==id||order.workingType!=='CONTRACT_PRICE'||
       Number(order.triggerPrice)!==Number(leg.triggerPrice)||
       (leg.role!=='SL'&&Number(order.quantity)!==Number(leg.qty)))
     throw Error('Thông tin SL/TP cần hủy khác lệnh OCC đã xác minh');
   };
   const lastAttempt=prior.retryAt??prior.exchangeSentAt;
   if(!allowRetry||!prior.stepCleanup||(!auto&&prior.retryAt!=null)||!Number.isSafeInteger(lastAttempt)||
      lastAttempt<=0||api.exchangeNow()-lastAttempt<=15000)
    throw Error('Đợi Binance xác nhận hủy SL/TP '+id);
   verifyActive(row);
   for(let i=0;i<2;i++){
    const a=await custodyAccount(this,owned.entry,await this.inspect());
    const rows=onlyWatchedEntriesRemoved(this,owned.entry,await api.get('/fapi/v1/openAlgoOrders',{symbol}));
    verifyReversalAlgos(this,owned,rows);
    if(this.api!==api||this.symbol!==symbol||a.symbol!==symbol||a.dualSidePosition!==false||
       !a.positionSourcesAgree||a.accountPositionBTC!==0||a.positionBTC!==0||a.openOrders||a.openAlgos!==rows.length)
     throw Error(symbol+' chưa xác nhận FLAT và SL/TP ổn định');
    verifyActive(rows.find(o=>String(o.algoId)===id));
   }
   row=await exact();verifyActive(row);
   if(this.api!==api||JSON.stringify(readReversalIntent(this))!==JSON.stringify(prior))
    throw Error('Intent hoặc kết nối đổi trong lúc đối soát');
   this.saveIntent({...prior,retryAt:api.exchangeNow()});
   await api.del('/fapi/v1/algoOrder',{symbol,algoId:id});
   row=await exact();
  }
  verifyTerminalProtectionLeg(this,owned,row,id);
  const after=onlyWatchedEntriesRemoved(this,owned.entry,await api.get('/fapi/v1/openAlgoOrders',{symbol}));
  verifyReversalAlgos(this,owned,after);
  if(after.some(o=>String(o.algoId)===id))throw Error('SL/TP vừa hủy vẫn đang mở');
  return id;
 }
 // Monitor only the position and orders that OCC placed; never cancel unknown orders.
 async monitor(){
  if(!this.api||this.environment!=='production'||this.busy||this.pendingLimit||hasContinuation(this)||!this.activeProtection)return;
  const recovery=this.stepMonitorRecovery,entry=this.activeProtection.entry;
  if(this.halted&&(!recovery||recovery.api!==this.api||recovery.entryId!==String(entry.orderId)||
    recovery.clientId!==entry.clientPrefix||recovery.message!==this.error))return;
  const stepped=this.config.stepStopEnabled||isSteppedStop(this.activeProtection.stop)||this.hasPendingStepStop();
  this.busy=true;
  let checkingStep=!!recovery;
  try{
   if(recovery&&this.hasPendingStepStop())await advanceStepStop(this,{recoverOnly:true,retryConfirmedCancel:'auto'});
   this.assertNoPendingStepStop();
   checkingStep=stepped;
   const rows=await this.api.get('/fapi/v3/positionRisk',{symbol:this.symbol});
   const p=Array.isArray(rows)?rows.find(x=>x.symbol===this.symbol&&x.positionSide==='BOTH'):null;
   if(!Array.isArray(rows)||(p&&!Number.isFinite(Number(p.positionAmt))))throw Error('Không xác minh được vị thế BTCUSDT');
   const amt=p?Number(p.positionAmt):0;
   const rawAlgos=await this.api.get('/fapi/v1/openAlgoOrders',{symbol:this.symbol});
   const algo=onlyWatchedEntriesRemoved(this,this.activeProtection.entry,rawAlgos);
   if(!Array.isArray(algo))throw Error('Không xác minh được danh sách SL/TP');
   checkingStep=false;
   const managed=this.activeProtection;
   // A missing TP can mean either a fill or a cancellation. The audit resolves
   // actual child orders before repairing protection or closing a TP3 remainder.
   if(amt!==0){
    const isOpen=leg=>leg&&algo.some(row=>String(row.algoId)===String(leg.id)&&row.clientAlgoId===leg.clientId);
    const missing=managed.tps.filter(leg=>!isOpen(leg));
    const missingQty=missing.reduce((sum,leg)=>sum+Number(leg.qty),0);
    const reducedQty=Number(managed.entry.qty)-Math.abs(amt);
    const tolerance=Math.min(this.filters.stepSize*1e-5,1e-7);
    if(!isOpen(managed.stop)||missing.some(leg=>leg.role==='TP3')||missingQty>reducedQty+tolerance)
     this.needsProtectionAudit=true;
   }
   const owned=stepped?reversalProtection(this,managed):null;
   const ours=[...algo];
   if(owned){
    verifyReversalAlgos(this,owned,ours,{allowTriggering:true});
    // A triggered conditional order is leaving the open list. Its child
    // MARKET and the position may become visible on different ticks.
    if(ours.some(o=>['TRIGGERING','TRIGGERED'].includes(o.algoStatus))&&
       (amt===0||(Math.sign(amt)===(managed.entry.side==='LONG'?1:-1)&&
        ours.some(o=>matchesManagedStop(o,managed.stop,Math.abs(amt))))))return;
   }
   else{
    const expected=new Map([managed.stop,...managed.tps].map(x=>[String(x.id),x.clientId]));
    if(ours.some(o=>o.symbol!==this.symbol||!expected.has(String(o.algoId))||
       o.clientAlgoId!==expected.get(String(o.algoId))))
     throw Error('Algo không trùng OCC checkpoint; không tự hủy lệnh');
   }
   if(amt===0){
    checkingStep=stepped;
    // Verify FLAT twice before modifying exchange-side protective orders.
    const verified=await custodyAccount(this,entry,await this.inspect());
    if(verified.positionBTC!==0||verified.positionSourcesAgree!==true||verified.dualSidePosition!==false||verified.openOrders!==0||
       verified.openAlgos!==algo.length)
     throw Error('Binance chưa xác nhận BTC FLAT và số SL/TP ổn định');
    const prior=stepped?readReversalIntent(this):null;
    let settled=null;
    if(stepped&&prior?.phase==='STALE_ALGO_CANCEL_SENDING'){
     // A lost DELETE reply must be resolved by ID before moving on to
     // another leg. An active or unrecognized order keeps trading locked.
     settled=await this.resolveStepCleanupCancel(owned,prior,ours,{allowRetry:!!recovery});
    }else if(stepped&&(prior?.phase!=='PROTECTED'||prior.clientId!==entry.clientPrefix||String(prior.orderId)!==String(entry.orderId)))
     throw Error('Intent OCC khác vị thế đã đóng; chưa thể dọn SL/TP');
    for(const item of ours){
     if(String(item.algoId)===settled)continue;
     const current=await custodyAccount(this,entry,await this.inspect());
     if(current.positionBTC!==0||current.positionSourcesAgree!==true||current.dualSidePosition!==false||current.openOrders!==0)
      throw Error('Vị thế BTC thay đổi trước khi hủy Algo');
     this.recordCleanupCancel(managed.entry,item.algoId,stepped);
     await this.api.del('/fapi/v1/algoOrder',{symbol:this.symbol,algoId:item.algoId});
    }
    await verifyEmptySymbol(this,a=>custodyAccount(this,entry,a));
    this.clearClosedProtection(ours.length);
    this.log('FLAT',this.symbol+' đã đóng hết. Binance xác nhận không còn lệnh chờ.');
   }else{
    const sameSide=Math.sign(amt)===(managed.entry.side==='LONG'?1:-1);
    const stop=managed.stop,hasStop=ours.some(x=>matchesManagedStop(x,stop,Math.abs(amt))&&
     ['NEW','ACCEPTED','PENDING_NEW'].includes(x.algoStatus));
    if(sameSide&&!hasStop&&isSteppedStop(stop)){
     // The conditional order can leave openAlgoOrders before the child
     // MARKET fill reaches both position endpoints. Never close it twice.
     checkingStep=true;
     const row=await this.api.get('/fapi/v1/algoOrder',{symbol:this.symbol,algoId:stop.id});
     if(row?.symbol!==this.symbol||row.positionSide!=='BOTH'||row.side!==owned.closeSide||
       !matchesManagedStop(row,stop)||!['CANCELED','EXPIRED','REJECTED'].includes(row.algoStatus))
      throw Error(this.symbol+' · Đợi Binance đối soát SL đã kích hoạt và vị thế còn lại');
     const current=await this.inspect();
     if(!current.positionSourcesAgree||current.positionBTC!==amt)
      throw Error(this.symbol+' · Vị thế chưa đồng bộ sau khi SL ngừng hoạt động');
     checkingStep=false;
    }
    if(!sameSide||!hasStop)
     throw Error('Vị thế '+this.symbol+' đổi chiều hoặc lệnh SL đã mất; cần xử lý trên Binance Futures thật ngay');
    if(recovery){
     checkingStep=true;
     const current=await this.inspect();
     if(!current.positionSourcesAgree||current.positionBTC!==amt)throw Error('Vị thế Binance chưa đồng bộ sau khi dời SL');
     await this.verifyManagedPositionForResume({monitorOnly:!this.armed});
     checkingStep=false;
    }
    if(this.config.stepStopEnabled&&Math.abs(amt)<Number(managed.entry.qty)){
     checkingStep=true;
     await advanceStepStop(this,{openAlgos:algo});
    }
    if(recovery){
     this.stepMonitorRecovery=null;this.halted=false;this.error=null;
     this.log('STEP_STOP_RECONCILED',this.symbol+' · Đã xác minh lại vị thế và SL/TP đang hoạt động.');
    }
   }
  }catch(e){
// Preserve explicit Auto ON selection, but block further entries while safety is unknown.
   this.halted=true;this.error=e.message;
   this.log('HALTED','Đã khóa giao dịch '+this.symbol+': '+e.message);
   // A verified STOP already guarded this position before the move began.
   if(checkingStep||this.hasPendingStepStop()){
    this.rememberStepMonitorFailure(this.error,recovery?recovery.remaining-1:6);
    return;
   }
   this.stepMonitorRecovery=null;
   // The original entry may already have closed outside OCC and been replaced.
   // The audit must attribute all subsequent fills before mutating a live position.
   this.needsProtectionAudit=true;
   if(this.observeExistingOnly&&!this.armed)this.recoveryStatus='manual_required';
  }finally{this.busy=false;}
 }
 async reconcileFlat({internalLock=false}={}){
  this.assertNoPendingStepStop();
  if(!this.api||this.environment!=='production'||(this.busy&&!internalLock)||this.armed)
   throw Error('Chỉ đối soát khi đã ngắt Auto và có kết nối Futures thật');
  if(!internalLock)this.busy=true;
  try{
   await verifyEmptySymbol(this);
   new ProtectionCheckpoint(this.protectionPath).save({phase:'IDLE',entry:null,stop:null,tps:[],inFlight:null,halted:false});
   this.saveIntent({phase:'CLEARED',at:Date.now()});
   this.activeProtection=null;this.previousProtection=null;this.observeExistingOnly=false;this.halted=false;this.error=null;this.log('RECOVERED','Đã xác minh vị thế và lệnh '+this.symbol+' Futures thật hoàn toàn sạch');
   return this.snapshot();
  }finally{if(!internalLock)this.busy=false;}
 }

}

installLimitEntry(BrowserFutures);
installProtectionRepair(BrowserFutures);
installAutoReconcile(BrowserFutures);
