import {hasContinuation} from './futures-continuation.mjs';
// Explicit opt-in for one symbol. Signal dispatch still requires a live feed,
// the normal sizing preflight and a new signal detected after arming.
import {adoptExchangePosition,hasAdoptionTransfer} from './futures-adopt-position.mjs';
import {adoptPendingEntries,maintainAdoptedEntries} from './futures-adopt-pending.mjs';
import {cleanupFlatSymbolExits} from './futures-adopt-exits.mjs';
import {ProtectionCheckpoint} from './futures-protection-checkpoint.mjs';
import {verifyEmptySymbol} from './futures-flat-proof.mjs';
import {readReversalIntent} from './futures-reversal-recovery.mjs';
import {prepareAutoSymbol} from './futures-auto-setup.mjs';

function checkPosition(s,a){
 if(a?.symbol!==s.symbol||!a.canTrade||a.dualSidePosition!==false||a.positionSourcesAgree!==true)
  throw Error(s.symbol+' · Đợi Binance xác nhận vị thế One-way và quyền giao dịch.');
}

function claimSession(s,assertCurrent){
 assertCurrent();
 if(s.busy||s.connecting||!s.api)throw Error('Đang chờ thao tác Binance của '+s.symbol);
 s.busy=true;
}
async function readPosition(s,assertCurrent){
 claimSession(s,assertCurrent);
 try{
  const account=await s.inspect();assertCurrent();checkPosition(s,account);return account;
 }finally{s.busy=false;}
}

export async function maintainAdoptedOrders(s){
 if(!s.adoptedEntries||s.busy||s.connecting||!s.api)return;
 const api=s.api;
 const assertCurrent=()=>{if(s.api!==api)throw Error('Kết nối Binance đã thay đổi');};
 s.busy=true;
 try{
  await maintainAdoptedEntries(s,{assertCurrent,onPosition:args=>adoptExchangePosition(s,args)});
 }finally{s.busy=false;}
}

export async function activateSymbol(s,{assertCurrent,marketReady,quote}){
 let account=await readPosition(s,assertCurrent);
 let watch=[],externalPending=false;
 if(account.openOrders||account.openAlgos||s.adoptedEntries){
  claimSession(s,assertCurrent);
  try{
   const enrolled=await adoptPendingEntries(s,{account,assertCurrent});
   externalPending=enrolled.pending;watch=enrolled.watch;
   account=enrolled.account??account;checkPosition(s,account);
  }finally{s.busy=false;}
  assertCurrent();
 }
 const local=!!(hasContinuation(s)||s.pendingLimit||s.activeProtection||s.previousProtection||s.halted||s.hasPendingStepStop()||hasAdoptionTransfer(s));
 let native=null,retireFlat=false;
 if(local){
  try{native=await s.autoReconcile();}
  catch(e){
   if(s.pendingLimit||s.hasPendingStepStop()||hasAdoptionTransfer(s))throw e;
   // Explicit takeover can retire a settled checkpoint after proving FLAT.
   // A journaled submission, cancel or reversal still needs exchange readback.
   if(!account.positionBTC){
    const cp=new ProtectionCheckpoint(s.protectionPath).load(),prior=readReversalIntent(s);
    const settled=(!cp||['IDLE','PROTECTED'].includes(cp.phase))&&!cp?.inFlight&&!cp?.cleanup&&
     (!prior||['PROTECTED','CLEARED'].includes(prior.phase));
    if(!settled||externalPending)throw e;
    retireFlat=true;
   }
  }
  if(native?.status==='skipped'&&(s.busy||s.connecting))throw Error('Đang có thao tác Binance trên '+s.symbol);
  account=await readPosition(s,assertCurrent);
 }
 claimSession(s,assertCurrent);
 try{
  const pending=!!s.pendingLimit||externalPending;
  if(s.pendingLimit&&native?.status!=='pending')throw Error('Đang đối soát lệnh LIMIT đã gửi của '+s.symbol);
  if(account.positionBTC!==0){
   if(native?.status!=='protected'||!s.activeProtection){
    if(s.pendingLimit)throw Error('Đang xác minh phần LIMIT đã khớp của '+s.symbol);
    await adoptExchangePosition(s,{account,assertCurrent,watch,explicit:true});
   }
  }else if(!pending&&(account.openAlgos||account.openOrders)){
   if(!retireFlat){
    const intent=readReversalIntent(s);
    if(s.activeProtection||s.previousProtection||s.hasPendingStepStop()||(intent&&intent.phase!=='CLEARED'))
     throw Error('Chưa xác minh xong thao tác trước khi dọn lệnh '+s.symbol);
   }
   await cleanupFlatSymbolExits(s,{assertCurrent});
  }
  if(retireFlat&&!account.positionBTC){
   await verifyEmptySymbol(s);assertCurrent();s.clearClosedProtection(0);
  }
  assertCurrent();
  if(pending||s.activeProtection){
   s.observeExistingOnly=!!s.activeProtection;s.armed=true;s.armEpoch++;s.halted=false;s.error=null;
   s.recoveryStatus=pending?'watching_orders':'monitoring';
   s.log('AUTO_ON',s.symbol+(pending?' · Đang theo dõi lệnh chờ trên Binance':' · Đang quản lý vị thế và SL/TP trên Binance'));
   return;
  }
 }finally{s.busy=false;}
 if(!marketReady())throw Error('Đang chờ nến M15 và giá trực tiếp của '+s.symbol);
 const preparedAPI=s.api,preparedConfig=JSON.stringify(s.config);
 const assertPrepared=()=>{
  assertCurrent();
  if(s.api!==preparedAPI||JSON.stringify(s.config)!==preparedConfig)
   throw Error(s.symbol+' · Kết nối hoặc cấu hình đã đổi trong lúc chuẩn bị AUTO.');
 };
 claimSession(s,assertPrepared);
 try{
  await prepareAutoSymbol(s,{assertCurrent:assertPrepared});
 }finally{s.busy=false;}
 assertPrepared();
 if(!marketReady())throw Error('Đang chờ nến M15 và giá trực tiếp của '+s.symbol);
 const price=await quote();assertPrepared();
 await s.arm('CHAP NHAN BTC FUTURES',price,{symbolScoped:true,assertCurrent:assertPrepared});
}
