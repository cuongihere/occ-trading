import {simulate} from './backtest.mjs';
import {validateLiveConfig} from './futures-sizing.mjs';
import {M15,H4} from './occ-signal-engine.mjs';
const minute=60000,day=86400000;
let last=0;
async function read(path,params={},cache=false){
 const url='https://fapi.binance.com/fapi/v1/'+path+'?'+new URLSearchParams(params);
 const store=cache?await self.caches?.open('occ-bars-v1').catch(()=>null):null;
 const cached=await store?.match(url);
 if(cached)return cached.json();
 await new Promise(r=>setTimeout(r,Math.max(0,last+500-Date.now())));
 last=Date.now();
 const res=await fetch(url,{credentials:'omit',signal:AbortSignal.timeout(25000)});
 if(!res.ok)throw Error('Binance '+path+' HTTP '+res.status+' · Hãy thử lại sau');
 const data=await res.json();
 if(store&&data.length===+params.limit)await store.put(url,new Response(JSON.stringify(data))).catch(()=>{});
 return data;
}
self.onmessage=async({data:x})=>{
 try{
  validateLiveConfig(x.config);
  const {symbol,start,end}=x;
  if(!/^[A-Z0-9]{2,20}USDT$/.test(symbol)||!(end>start&&end<=Date.now()&&end-start<=366*day)||start%M15||end%M15)throw Error('Kiểm tra mã, thời gian đã đóng và giới hạn 366 ngày');
  const info=(await read('exchangeInfo')).symbols.find(s=>s.symbol===symbol&&s.contractType.endsWith('PERPETUAL'));
  if(!info)throw Error('Không tìm thấy hợp đồng '+symbol);
  const filter=k=>info.filters.find(f=>f.filterType===k),lot=filter('LOT_SIZE');
  const filters={step:+lot.stepSize,minQty:+lot.minQty,maxQty:+lot.maxQty,tick:+filter('PRICE_FILTER').tickSize,minNotional:+filter('MIN_NOTIONAL').notional};
  const warmStart=start-32*M15,anchor=Math.floor(warmStart/H4)*H4;
  const h4=await read('klines',{symbol,interval:'4h',endTime:anchor-1,limit:200});
  const warm=await read('klines',{symbol,interval:'15m',startTime:anchor,endTime:start-1,limit:64});
  if(+warm.at(-1)?.[0]!==start-M15||+warm[0][0]!==anchor)throw Error('Thiếu nến khởi tạo OCC');
  const funding=[];
  if(x.useFunding){
   let from=start;
   while(from<end){
    const page=await read('fundingRate',{symbol,startTime:from,endTime:end-1,limit:1000});
    funding.push(...page);
    if(page.length<1000)break;
    from=+page.at(-1).fundingTime+1;
   }
  }
  const minutes=[];
  for(let from=start;from<end;){
   const to=Math.min(end,(Math.floor(from/day)+1)*day,from+960*minute);
   postMessage({progress:'Tải nến 1 phút · '+Math.floor(100*(from-start)/(end-start))+'%'});
   const limit=(to-from)/minute;
   const rows=await read('klines',{symbol,interval:'1m',startTime:from,endTime:to-1,limit},true);
   if(rows.length!==limit)throw Error('Thiếu nến ngày '+new Date(from).toISOString().slice(0,10));
   for(const row of rows)minutes.push(row.slice(0,5).map(Number));
   from=to;
  }
  postMessage({progress:'Mô phỏng OCC…'});
  postMessage({result:simulate({...x,h4,warm,filters,minutes,funding}),fundingCount:funding.length});
 }catch(e){postMessage({error:e.message});}
};
