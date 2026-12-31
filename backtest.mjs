import {enabled,sidewayFilter} from './backtest-sideway.mjs';
import {OCCSignalEngine,M15} from './occ-signal-engine.mjs';
import {validateLiveConfig,liveTargets,bufferedEntryStop,roundTick,floorStep,splitTakeProfitLots} from './futures-sizing.mjs';

export function simulate(input,engine){return replay(input,engine).next().value;}
function* replay({symbol,sideway,shared,coarse=false,config,capital,fee,slip,maintenance,filters,h4,warm,minutes,funding=[]},engine=new OCCSignalEngine({symbol})){
 const dt=coarse?M15:60000,stride=M15/dt;
 const c=validateLiveConfig(config),{tick,step,minQty,maxQty,minNotional}=filters;
 if(![capital,tick,step,minQty,maxQty,minNotional].every(x=>Number.isFinite(x)&&x>0)||
 ![fee,slip,maintenance].every(x=>Number.isFinite(x)&&x>=0&&x<10)||!minutes.length||minutes[0][0]%M15||minutes.length%stride)throw Error('Kiểm tra vốn, phí, dữ liệu và bước giá');
 if(!(c.tp1Val<c.tp2Val&&c.tp2Val<c.tp3Val))throw Error('Cần TP1 < TP2 < TP3');
 const gate=enabled(sideway)?sidewayFilter(sideway,c):null;
 const start=minutes[0][0];
 engine.warmup(h4,warm,start);engine.setHealthy(true);engine.setRunning(true);
 let cash=capital,peak=cash,dd=0,fees=0,carry=0,skipped=0,expired=0,adds=0,fi=0;
 let p=null,pending=null,signal=null,bar,t,hi,lo;
 const trades=[],curve=[],bars=[],events=[];
 const market=(price,d)=>price*(1+d*slip/100);
 function record(type,price,qty,pnl){
  const cost=price*qty*fee/100;
  cash+=pnl-cost;fees+=cost;
  events.push({t,type,price,qty,pnl:pnl-cost,side:p.side,stop:p.stop});
 }
 function exit(type,price,qty=p.qty){
  const fill=market(price,-p.d);
  record(type,fill,qty,p.d*(fill-p.entry)*qty);
  if(qty>=p.qty-1e-10){
   trades.push({start:p.start,t,side:p.side,entry:p.entry,fill,type,pnl:cash-p.before,adds:p.adds});
   p=null;
  }else p.qty=+(p.qty-qty).toFixed(12);
 }
 function enter(side,price,add=false,limit=false){
  const d=side==='LONG'?1:-1,fill=limit?price:market(price,d);
  const margin=add?c.continuationMarginUSDT:c.marginUSDT;
  const q=floorStep(margin*c.leverage/fill,step),old=p?.qty||0;
  const available=cash+(p?old*d*(price-p.entry)-old*p.entry/c.leverage:0);
  const free=shared?shared.free:available;
  if(free<margin+q*fill*fee/100||q<minQty||q>maxQty||q*fill<minNotional){skipped++;return;}
  const qty=+(old+q).toFixed(12),entry=((p?.entry||0)*old+q*fill)/qty;
  const legs=splitTakeProfitLots(qty,step,c),levels=liveTargets(entry,side,c);
  if(legs.some(x=>x<minQty||x>maxQty)||Object.values(levels).some(x=>x<=0)){skipped++;return;}
  const targets=[levels.tp1,levels.tp2,levels.tp3].map(x=>roundTick(x,tick,d>0?'up':'down'));
  const stop=roundTick(levels.stop,tick,d>0?'down':'up');
  if(!stop||new Set(targets).size<3){skipped++;return;}
  p={side,d,entry,qty,legs,targets,stop,n:0,before:p?.before??cash,start:p?.start??t,adds:add?p.adds+1:0};
  if(add)adds++;
  record(add?'Thêm':'Mở',fill,q,0);
 }
 function apply(s,open){
  const side=s.side,d=side==='LONG'?1:-1;
  if(s.kind==='CONTINUATION'){
   if(c.continuationEnabled&&p?.side===side&&p.adds<c.continuationMaxAdds)enter(side,open,true);
   return;
  }
  if(p&&p.side!==side&&c.reverseOnSignal)exit('Đảo chiều',open);
  if(p||!(c.side==='BOTH'||c.side===side))return;
  if(c.entryMode==='MARKET')return enter(side,open);
  const basis=c.limitBasis==='M15_CLOSE'?s.candleClose:s.crossPrice;
  const raw=c.limitBasis==='OCC_TRIGGER'?s.triggerPrice:(d>0?Math.min:Math.max)(basis,open)*(1-d*c.limitOffsetPct/100);
  if(!(raw>0)){skipped++;return;}
  const price=roundTick(raw,tick,d>0?'down':'up');
  if((open-price)*d<=0||!price){skipped++;return;}
  pending={price,side,d,until:t+c.limitWaitSeconds*1000};
 }
 function protect(open,high,low,justFilled){
  const {d,entry,side}=p;
  const adverse=d>0?low:high,favorable=d>0?high:low;
  const liq=entry*(1-d/c.leverage)/(1-d*maintenance/100);
  const liquid=d*(liq-p.stop)>0;
  const level=liquid?liq:p.stop;
  if(d*(adverse-level)<=0){
   const price=d*(open-level)<0?open:level;
   return exit(liquid||d*(price-liq)<=0?'Thanh lý ước tính':'SL',price);
  }
  if(justFilled)return;
  while(p&&d*(favorable-p.targets[p.n])>=0){
   const i=p.n++;
   exit('TP'+(i+1),p.targets[i],i===2?p.qty:p.legs[i]);
   if(p&&c.stepStopEnabled){
    const next=roundTick(bufferedEntryStop(i?p.targets[0]:entry,side,c.stepStopBufferPct),tick,d>0?'down':'up');
    if(d*(next-p.stop)>0){
     p.stop=next;events.push({t,type:'Dời SL',side,price:next,qty:p.qty,pnl:0,stop:next});
     if(d*(adverse-next)<=0)return exit('SL',next);
    }
   }
  }
 }
 for(let i=0;i<minutes.length;i++){
  const [time,o,h,l,close]=minutes[i].slice(0,5).map(Number);
  t=time;
  if(t!==start+i*dt||![o,h,l,close].every(x=>Number.isFinite(x)&&x>0)||h<Math.max(o,close)||l>Math.min(o,close))throw Error((coarse?'Nến M15':'Nến 1 phút')+' bị thiếu hoặc sai tại '+new Date(start+i*dt).toISOString());
  while(fi<funding.length&&funding[fi].fundingTime<t+dt){
   const f=funding[fi++];
   if(p&&f.fundingTime>=t){
    const amount=-p.d*p.qty*(+f.markPrice||o)*Number(f.fundingRate);
    if(!Number.isFinite(amount))throw Error('Funding không hợp lệ');
    carry+=amount;cash+=amount;events.push({t,type:'Funding',price:+f.markPrice||o,side:p.side,qty:p.qty,pnl:amount,stop:p.stop});
   }
  }
  const reserve=()=>p?p.qty*p.entry/c.leverage:0;
  const balance=price=>cash-capital+(p?p.d*p.qty*(price-p.entry):0);
  if(shared)yield {net:balance(o),reserved:reserve()};
  if(signal){apply(signal,o);signal=null;}
  let filled=false;
  if(pending){
   const {until,d,price,side}=pending;
   const atOpen=d*(o-price)<=0;
   if(t<until&&(atOpen||(t+dt<=until&&d*((d>0?l:h)-price)<=0))){
    enter(side,atOpen?o:price,false,true);pending=null;filled=!atOpen;
   }else if(t+dt>=until){expired++;pending=null;}
  }
  if(shared)yield {net:balance(o),reserved:reserve()};
  if(p)protect(o,h,l,filled);
  if(i===minutes.length-1&&p){t+=dt-60000;exit('Cuối kỳ',close);t=time;}
  const equity=cash+(p?p.d*p.qty*(close-p.entry):0);
  if(shared)yield {net:balance(close),reserved:reserve()};
  peak=Math.max(peak,equity);dd=Math.max(dd,100*(peak-equity)/peak);
  if(i%stride===0){bar={time:t,open:o,closeTime:t+M15-1};hi=h;lo=l;}
  hi=Math.max(hi,h);lo=Math.min(lo,l);
  if(i%stride===stride-1){
   Object.assign(bar,{high:hi,low:lo,close});
   signal=engine.onCandle(bar,{live:true,observedAt:t+dt})||engine.continuationSignal;
   if(gate){
    const band=engine.history?.at(-1);
    if(band){
     bar.occMid=(band.openSeries+band.closeSeries)/2;
     bar.trigger=bar.close-8*(band.closeSeries-band.openSeries);
    }
    const trend=band?(band.closeSeries>band.openSeries?'LONG':band.closeSeries<band.openSeries?'SHORT':null):signal?.side;
    signal=gate.observe(bar,signal,trend);
   }
   bars.push(bar);curve.push({t:t+dt-60000,equity,dd:100*(peak-equity)/peak});
  }
 }
 const wins=trades.filter(x=>x.pnl>0),losses=trades.filter(x=>x.pnl<0);
 const sum=a=>a.reduce((n,x)=>n+x.pnl,0);
 let streak=0,maxLoss=0;
 for(const x of trades){streak=x.pnl<0?streak+1:0;maxLoss=Math.max(maxLoss,streak);}
 return {filter:gate?.stats(),cash,net:cash-capital,dd,fees,carry,skipped,expired,adds,trades,events,bars,curve,maxLoss,wins:wins.length,losses:losses.length,pf:losses.length?-sum(wins)/sum(losses):null};
}

// All markets first mark at the same open. New orders share free margin
// in list order. Proceeds from intraminute exits are available next minute.
export function portfolio(inputs){
 const capital=inputs[0]?.capital,n=inputs[0]?.minutes.length;
 if(!n||inputs.some(x=>x.capital!==capital||x.minutes.length!==n||x.minutes[0][0]!==inputs[0].minutes[0][0]||x.coarse))throw Error('Cần cùng vốn và kỳ test M1');
 const shared={free:capital},streams=inputs.map(x=>replay({...x,shared}));
 let equity=capital,peak=capital,dd=0,maxMargin=0,lowest=capital;
 const curve=[];
 for(let i=0;i<n;i++){
  const opening=streams.map(s=>s.next().value);
  shared.free=opening.reduce((v,r)=>v+r.net-r.reserved,capital);
  let margin=0;
  for(const [j,s] of streams.entries()){
   const r=s.next().value;
   shared.free+=r.net-opening[j].net+opening[j].reserved-r.reserved;
   margin+=r.reserved;
  }
  maxMargin=Math.max(maxMargin,margin);lowest=Math.min(lowest,shared.free);
  equity=streams.reduce((v,s)=>v+s.next().value.net,capital);
  peak=Math.max(peak,equity);dd=Math.max(dd,100*(peak-equity)/peak);
  if(i%15===14)curve.push(equity);
 }
 const rows=streams.map((s,j)=>{
  const r=s.next().value;
  return {symbol:inputs[j].symbol,blocked:r.filter?.blocked||0,net:r.net,skipped:r.skipped,total:r.trades.length,fees:r.fees,carry:r.carry};
 });
 return {net:equity-capital,dd,maxMargin,lowest,rows,curve};
}
