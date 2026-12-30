const day=86400000;
export function universe(info,volumes,{scope,minAge,minVolume,start,at,symbols}){
 const volume=new Map(volumes.map(r=>[r.symbol,+r.quoteVolume]));
 const eligible=info.filter(r=>r.status==='TRADING'&&r.quoteAsset==='USDT'&&r.contractType==='PERPETUAL'&&/^[A-Z0-9]{2,20}USDT$/.test(r.symbol)&&
  r.onboardDate<=Math.min(at-minAge*day,start)&&volume.get(r.symbol)>=minVolume*1e6)
 .sort((a,b)=>volume.get(b.symbol)-volume.get(a.symbol)).map(r=>r.symbol);
 return scope==='custom'?symbols.filter(s=>eligible.includes(s)):eligible.slice(0,Number(scope)||eligible.length);
}
const clip=n=>Math.max(0,Math.min(1,n));
export function metrics(r,x){
 const capital=x.capital,roi=r.net*100/capital;
 const months={};
 let prev=capital;
 for(const pt of r.curve){
  const key=new Date(pt.t+7*3600000).toISOString().slice(0,7);
  months[key]=(months[key]||0)+(pt.equity-prev)*100/capital;prev=pt.equity;
 }
 const vals=Object.values(months),positive=vals.filter(v=>v>0).length;
 const mean=roi/vals.length,sd=Math.sqrt(vals.reduce((n,v)=>n+(v-mean)**2,0)/vals.length);
 const total=r.trades.length,liquid=r.trades.some(t=>t.type.startsWith('Thanh lý'));
 const pf=r.pf??(r.wins?Infinity:0);
 const raw=25*positive/vals.length+20*clip(1-r.dd/30)+15*clip((pf-1)/1.0)+15*clip(mean/5)+15*clip(mean/(sd+1))+5*clip(1-r.maxLoss/10)+5*clip(total/100);
 const score=liquid||roi<=0?0:Math.round(raw*Math.min(1,Math.sqrt(total/30)));
 return {blocked:r.filter?.blocked||0,sl:r.trades.filter(t=>t.type==='SL').length,reversals:r.trades.filter(t=>t.type==='Đảo chiều').length,net:r.net,roi,dd:r.dd,total,wins:r.wins,months,positive,pf,score,liquid,streak:r.maxLoss};
}
export function shortlist(rows,n){
 const sorted=rows.filter(r=>r.total>0).sort((a,b)=>b.score-a.score||b.roi-a.roi);
 return [...new Set(sorted.map(r=>r.symbol))].slice(0,n);
}
