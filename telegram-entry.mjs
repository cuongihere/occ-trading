import {existsSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {prepareAutoSymbol} from './futures-auto-setup.mjs';
import {hasContinuation} from './futures-continuation.mjs';
import {validateLiveConfig} from './futures-sizing.mjs';
import {M15} from './occ-signal-engine.mjs';

function check(ok,message='Điều kiện vào lệnh Telegram không còn hợp lệ'){if(!ok)throw Error(message);}
function notDispatched(p,signal){
 const last=p.lastSignals.get(signal.symbol);
 check(last?.barTime!==signal.barTime||(last.status==='SIGNAL_SKIPPED'&&last.message==='AUTO OFF'),
  'OCC đã xử lý nến này');
}
function idle(s){
 check(!s.armed&&!s.autoEnableRequest&&!s.halted&&!s.busy&&!s.connecting&&!s.activeProtection&&
  !s.previousProtection&&!s.pendingLimit&&!s.adoptedEntries&&!s.hasPendingStepStop()&&!hasContinuation(s));
}
export class TelegramEntry{
 constructor(portfolio){this.p=portfolio;}
 account(){
  const b=this.p.btc;
  return b.environment==='production'&&b.api?.key&&b.api.secret&&!b.connecting?b.api:null;
 }
 autoRows(){
  return [...this.p.sessions()].map(([symbol,s])=>({
   symbol,s,epoch:s.armEpoch,request:s.autoEnableRequest,api:s.api,
   state:s.armed?'ON':s.autoEnableRequest?'CHỜ':'OFF',
   note:s.halted?'Cần đối soát':s.pendingLimit?'LIMIT chờ':s.activeProtection?'Có SL/TP':s.previousProtection?'Cần xác minh':''
  }));
 }
 async manage(row,remove,current){
  const p=this.p,{s,symbol,api}=row;
  let epoch=row.epoch,request=row.request;
  const guard=()=>{
   current();
   check(p.get(symbol)===s&&s.api===api&&s.armEpoch===epoch&&s.autoEnableRequest===request);
   if(api)check(api.key===this.account()?.key&&api.secret===this.account()?.secret);
  };
  guard();
  check(!remove||symbol!=='BTCUSDT');
  if(s.armed||request||(!remove&&s.pendingLimit)){
   // Same OFF action as the desktop. Disarm immediately, even during preflight.
   const stopping=p.disable(symbol);
   epoch++;request=null;
   try{await stopping;}catch{return 'Kiểm tra AUTO và LIMIT trên Binance. Chưa xác nhận hủy LIMIT.';}
   guard();
  }
  check(!s.armed&&!s.autoEnableRequest);
  if(!remove)return 'AUTO OFF · Giữ vị thế và SL/TP hiện có.';
  try{
   await p.serial(()=>p.remove(symbol,()=>{
    guard();idle(s);
   }));
   return 'Đã xóa khỏi danh sách. Giữ cấu hình và lịch sử.';
  }catch{
   if(p.get(symbol)!==s||s.armed||s.autoEnableRequest)throw Error('Trạng thái mã đã đổi');
   return 'AUTO OFF · Chưa xóa. Kiểm tra vị thế, lệnh chờ và đối soát trên OCC.';
  }
 }
 preview(signal){
  const p=this.p,{symbol,side}=signal,s=p.get(symbol);
  check(this.account()&&/^[A-Z0-9]+USDT$/.test(symbol)&&['LONG','SHORT'].includes(side)&&
   signal.eligible===true&&!signal.kind&&signal.time===signal.barTime+M15&&signal.time%M15===0&&signal.candleClose>0);
  notDispatched(p,signal);
  if(s)idle(s);
  let config=s?.config;
  if(!s){
   const file=resolve(p.dir,'futures-'+symbol+'-settings.json');
   const saved=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null;
   if(saved&&!saved.inheritDefault){
    const {inheritDefault,...local}=saved;
    config=validateLiveConfig(local);
   }else config=p.defaultConfig;
  }
  const c=config;
  check(c&&(c.side==='BOTH'||c.side===side));
  const text=[symbol+' '+side+' · M15 '+signal.candleClose,
   c.marginUSDT+' USDT × '+c.leverage+' · ISOLATED · '+c.entryMode,
   'SL '+c.slPercent+'% · TP '+[c.tp1Val,c.tp2Val,c.tp3Val].join('/')+' '+c.tpMode,
   'Chốt '+c.tp1Qty+'% / '+c.tp2Qty+'% / còn lại · Dời SL '+(c.stepStopEnabled?'đệm '+c.stepStopBufferPct+'%':'OFF'),
   'Đảo chiều '+(c.reverseOnSignal?'ON':'OFF')+' · Tiếp diễn '+(c.continuationEnabled?c.continuationMarginUSDT+' USDT × tối đa '+c.continuationMaxAdds:'OFF'),
   'Giá kiểm tra lệch tối đa 0,5% so với nến đóng. Hạn 120 giây từ lúc đóng nến.',
   'Xác nhận sẽ gửi lệnh Futures thật và bật AUTO cho cả tín hiệu sau đến khi bạn tắt AUTO.'];
  if(c.entryMode!=='MARKET')text.splice(2,0,c.limitBasis+' · lệch '+c.limitOffsetPct+'% · '+c.limitWaitSeconds+'s');
  return {signal,s,epoch:s?.armEpoch??0,account:this.account(),stop:p.telegramEpoch,
   start:p.monotonicClock(),age:p.clock()-signal.time,config:JSON.stringify(c),text:text.join('\n')};
 }
 async execute(ticket,current){
  try{return await this.open(ticket,current);}
  catch(error){
   this.p.log(ticket.signal.symbol,'TELEGRAM_FAILED','Kiểm tra trạng thái lệnh và AUTO · '+error.message);
   throw error;
  }
 }
 async open(ticket,current){
  const p=this.p,{signal,epoch,account}=ticket,{symbol,side}=signal;
  const valid=()=>{
   current();
   notDispatched(p,signal);
   const elapsed=p.monotonicClock()-ticket.start;
   check(this.account()===account&&p.telegramEpoch===ticket.stop&&elapsed>=0&&ticket.age>=0&&
    ticket.age+elapsed<120000&&p.clock()>=signal.time&&p.clock()-signal.time<120000);
  };
  valid();check(p.get(symbol)===ticket.s);
  if(!ticket.s)await p.add(symbol,()=>{valid();check(!p.get(symbol));});
  const s=p.get(symbol);
  const same=(armed=false)=>{
   valid();
   check(s&&p.get(symbol)===s&&s.armEpoch===epoch+Number(armed)&&s.armed===armed&&
    JSON.stringify(s.config)===ticket.config&&!s.autoEnableRequest&&!s.halted);
  };
  same();idle(s);
  if(symbol!=='BTCUSDT')await p.connectPeer(s);
  const api=s.api;
  for(let i=0;i<60;i++){
   same();
   if(p.feeds.get(symbol)?.healthy()&&p.marketSnapshot(symbol).live&&p.engines.get(symbol)?.ready)break;
   await delay(250);
  }
  const feed=p.feeds.get(symbol),gen=feed?.generation,engine=p.engines.get(symbol);
  const guard=(armed=false)=>{
   same(armed);
   check(api&&s.api===api&&api.key===account.key&&api.secret===account.secret&&s.environment==='production'&&
    feed&&feed===p.feeds.get(symbol)&&feed.generation===gen&&feed.healthy()&&engine?.ready&&engine===p.engines.get(symbol));
   const now=feed.now(),q=p.marketSnapshot(symbol),age=p.clock()-q.lastReceivedAt;
   check(now>=signal.time&&now-signal.time<120000&&q.symbol===symbol&&q.live&&age>=0&&age<=5000&&
    Math.abs(q.lastPrice/signal.candleClose-1)<=0.005+Number.EPSILON,
    'Hết hạn, giá cũ hoặc lệch trên 0,5% so với nến đóng');
   const a=engine.history.at(-2),b=engine.history.at(-1),dir=side==='LONG'?1:-1;
   check(a&&b&&b.time===signal.barTime&&a.time===b.time-M15&&b.close===signal.candleClose&&
    (a.closeSeries-a.openSeries)*dir<=0&&(b.closeSeries-b.openSeries)*dir>0,
    'Nến M15 và giao cắt OCC chưa khớp tín hiệu');
  };
  return p.serial(async()=>{
   guard();idle(s);
   await p.inspectPeers(symbol);
   guard();idle(s);
   s.busy=true;
   try{await prepareAutoSymbol(s,{assertCurrent:guard});}finally{s.busy=false;}
   guard();idle(s);
   await s.arm('CHAP NHAN BTC FUTURES',p.marketSnapshot(symbol).lastPrice,{symbolScoped:true,assertCurrent:guard});
   const previous=s.auditSignal;
   try{
    guard(true);
    check(!s.activeProtection&&!s.previousProtection&&!s.pendingLimit);
    s.auditSignal=signal;
    s.log('TELEGRAM_CONFIRMED','Telegram xác nhận '+symbol+' '+side+' và AUTO');
    await s.signal(signal,true,()=>p.marketSnapshot(symbol),()=>guard(true));
    const r=s.activeProtection,l=s.pendingLimit;
    check(!s.halted&&s.armed&&s.armEpoch===epoch+1&&p.get(symbol)===s);
    check((r?.entry?.symbol===symbol&&r.entry.side===side&&r.stop&&r.tps?.length===3)||
     (l?.phase==='LIMIT_PENDING'&&l.orderId&&l.side===side));
    p.select(symbol,true);
    return (r?'Đã khớp, đã đặt SL/TP':'Đã gửi LIMIT, chờ khớp')+' · AUTO ON';
   }catch(e){
    if(s.armed&&s.armEpoch===epoch+1)s.disarm();
    throw e;
   }finally{s.auditSignal=previous;}
  });
 }
}
