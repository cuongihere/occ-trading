import {enabled,summary} from './backtest-sideway.mjs';
import {cached,trim} from './backtest-cache.mjs';
import {universe,metrics} from './backtest-scan.mjs';
import {simulate,portfolio} from './backtest.mjs';
import {validateLiveConfig} from './futures-sizing.mjs';
import {M15,H4} from './occ-signal-engine.mjs';
const minute=60000,day=86400000;
let last=0;
async function read(path,params={},cache=false){
 const url='https://fapi.binance.com/fapi/v1/'+path+'?'+new URLSearchParams(params);
 if(cache){
  const hit=await cached(url).catch(()=>null);
  if(hit)return hit;
 }
 await new Promise(r=>setTimeout(r,Math.max(0,last+500-Date.now())));
 last=Date.now();
 const res=await fetch(url,{credentials:'omit',signal:AbortSignal.timeout(25000)});
 if(!res.ok)throw Error('Binance '+path+' HTTP '+res.status+' · Hãy thử lại sau');
 const data=await res.json();
 if(cache&&data.length===+params.limit)await trim(false,url,data).catch(()=>{});
 return data;
}
let instruments;
async function exchange(){return instruments??=(await read('exchangeInfo')).symbols;}
async function history(x,coarse=false){
  validateLiveConfig(x.config);
  const {symbol,start,end}=x;
  if(!/^[A-Z0-9]{2,20}USDT$/.test(symbol)||!(end>start&&end<=Date.now()&&end-start<=366*day)||start%M15||end%M15)throw Error('Kiểm tra mã, thời gian đã đóng và giới hạn 366 ngày');
  const info=(await exchange()).find(s=>s.symbol===symbol&&s.contractType.endsWith('PERPETUAL'));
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
  const minutes=[],dt=coarse?M15:minute;
  for(let from=start;from<end;){
   const to=Math.min(end,coarse?Infinity:(Math.floor(from/day)+1)*day,from+960*dt);
   postMessage({progress:symbol+(coarse?' · M15 · ':' · M1 · ')+Math.floor(100*(from-start)/(end-start))+'%'});
   const limit=(to-from)/dt;
   const rows=await read('klines',{symbol,interval:coarse?'15m':'1m',startTime:from,endTime:to-1,limit},true);
   if(rows.length!==limit)throw Error('Thiếu nến ngày '+new Date(from).toISOString().slice(0,10));
   for(const row of rows)minutes.push(row.slice(0,5).map(Number));
   from=to;
  }
  return {...x,h4,warm,filters,minutes,funding,coarse};
}
async function scan(x){
 const end=x.end-x.holdout*day;
 const data=await history({...x,end},x.coarse);
 const check=!x.coarse&&x.holdout?await history({...x,start:end}):null;
 if(x.useFunding&&(!data.funding.length||(check&&!check.funding.length)))throw Error('Thiếu funding');
 const rows=[],errors=[];
 for(const [i,{name,config,sideway}] of x.configs.entries()){
  try{
   const train=metrics(simulate({...data,config,sideway}),x);
   const test=check?metrics(simulate({...check,config,sideway}),x):null;
   rows.push({...train,symbol:x.symbol,i,test});
  }catch(e){errors.push(name+' · '+e.message);}
 }
 postMessage({rows,errors});
}
self.onmessage=async({data:x})=>{
 try{
  if(x.mode==='universe'){
   const all=universe(await exchange(),await read('ticker/24hr'),x);
   return postMessage({all});
  }
  if(x.mode==='scan')return await scan(x);
  if(x.mode==='portfolio'){
   const inputs=[];
   for(const symbol of x.symbols){
    const data=await history({...x,symbol});
    if(x.useFunding&&!data.funding.length)throw Error(symbol+' thiếu funding');
    inputs.push(data);
   }
   postMessage({progress:'Mô phỏng tài khoản chung…'});
   return postMessage({portfolio:portfolio(inputs)});
  }
  const data=await history(x);
  postMessage({progress:'Mô phỏng OCC…'});
  const baseline=enabled(x.sideway)?summary(simulate({...data,sideway:null})):null;
  postMessage({result:simulate(data),baseline,fundingCount:data.funding.length});
 }catch(e){postMessage({error:e.message});}
};
