// Private alerts only. No publisher, account credentials or order endpoints.
import {OCCSignalEngine,M15,H4} from './occ-signal-engine.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
const root='https://fapi.binance.com/fapi/v1/';
export class TelegramMarket {
 constructor({clock=Date.now,get=null,emit,pace=85}){
  this.since=clock();this.clock=clock;this.emit=emit;this.get=get||this.request.bind(this);this.pace=pace;
  this.engines=new Map();this.nextAt=0;this.blocked=0;this.last=0;this.active=true;
  this.stats={total:0,scanned:0,errors:0,signals:0,ready:0};
 }
 stop(){this.active=false;this.controller?.abort();}
 async request(path,params={}){
  const now=this.clock(),at=Math.max(now,this.nextAt);
  this.nextAt=at+this.pace;
  if(at>now)await sleep(at-now);
  if(!this.active||this.clock()<this.blocked)throw Error('Đã dừng quét');
  const res=await fetch(root+path+'?'+new URLSearchParams(params),{redirect:'error',
   signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(10000)])});
  if([418,429].includes(res.status)){
   this.blocked=this.clock()+Math.max(1800,Number(res.headers.get('retry-after'))||0)*1000;
   throw Error('Binance giới hạn lượt tải, tạm dừng quét');
  }
  if(!res.ok)throw Error('Binance HTTP '+res.status);
  return res.json();
 }
 async candle(symbol,end){
  let engine=this.engines.get(symbol);
  if(engine?.lastCandleTime===end-M15)return;
  const bars=await this.get('klines',{symbol,interval:'15m',limit:2,endTime:end-1});
  if(bars.length!==2||+bars[0][0]!==end-2*M15||+bars[1][0]!==end-M15)throw Error('Thiếu nến M15');
  if(!engine||engine.lastCandleTime!==end-2*M15){
   const start=Math.floor((end-2*M15)/H4)*H4;
   const h4=await this.get('klines',{symbol,interval:'4h',limit:200,endTime:start+H4-1});
   engine=new OCCSignalEngine({symbol});
   engine.warmup(h4,[bars[0]],end);
   engine.setHealthy(true);engine.setRunning(true);
   this.engines.set(symbol,engine);
  }
  const signal=engine.onCandle(bars[1],{live:true,observedAt:end});
  if(engine.history.length>4)engine.history.splice(0,engine.history.length-4);
  return signal;
 }
 async tick(){
  const now=this.clock(),end=Math.floor((now-2000)/M15)*M15;
  if(!this.active||this.running||now<this.blocked||end<=this.last)return;
  const initial=!this.last;
  this.running=true;this.controller=new AbortController();
  try{
   const data=await this.get('exchangeInfo');
   if(!this.active)return;
   const list=[...new Set(data.symbols.filter(x=>x.status==='TRADING'&&x.quoteAsset==='USDT'&&x.marginAsset==='USDT'&&
    ['PERPETUAL','TRADIFI_PERPETUAL'].includes(x.contractType)&&/^[A-Z0-9]{2,20}USDT$/.test(x.symbol)).map(x=>x.symbol))];
   if(!list.length)throw Error('Không tìm thấy hợp đồng USDT');
   for(const k of this.engines.keys())if(!list.includes(k))this.engines.delete(k);
   const s=this.stats={total:list.length,scanned:0,errors:0,signals:0,ready:0,end,initial};
   let index=0;
   const run=async()=>{
    while(this.active&&this.clock()>=this.blocked&&index<list.length){
     const symbol=list[index++];
     try{
      const signal=await this.candle(symbol,end);
      if(!initial&&end>this.since&&signal?.eligible&&this.active&&this.clock()-end<120000){
       this.emit(signal);s.signals++;
      }
     }catch(e){s.errors++;s.error=symbol+' · '+e.message;}
     s.scanned++;s.ready=this.engines.size;
    }
   };
   await Promise.all(Array.from({length:5},run));
   this.last=end;
  }catch(e){this.stats.error=e.message;this.blocked=Math.max(this.blocked,now+60000);}
  finally{this.running=false;}
 }
}
