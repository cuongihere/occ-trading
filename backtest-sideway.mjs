import {liveTargets} from './futures-sizing.mjs';

export const defaults=Object.freeze({cluster:false,crossCount:3,spreadPct:0.5,excursionPct:0.8,
 missed:false,missCount:3,remember:true,breakPct:0.1});
export const enabled=s=>!!(s?.cluster||s?.missed);
export function settings(raw){
 const o={...defaults,...raw};
 for(const k of ['cluster','missed','remember'])if(typeof o[k]!=='boolean')throw Error('Công tắc Sideway không hợp lệ');
 for(const [k,min,max] of [['crossCount',3,10],['missCount',2,10],['spreadPct',0,20],['excursionPct',0,20],['breakPct',0,5]]){
  if(!Number.isFinite(o[k])||o[k]<min||o[k]>max||(k.endsWith('Count')&&!Number.isInteger(o[k])))
   throw Error('Kiểm tra thông số Sideway · '+k+' ('+min+'–'+max+')');
 }
 return o;
}

// Signal legs measure hypothetical movement, independent of fills and SL.
// The signal candle itself predates entry and cannot count toward its TP1.
export function sidewayFilter(raw,c){
 const o=settings(raw),legs=[],zones=[];
 let leg=null,zone=null,latest=null,blocked=0,breakouts=0;
 function observe(b,signal,trend){
  const cross=signal&&signal.kind!=='CONTINUATION';
  if(cross)latest=signal.side;
  if(!zone&&leg){
   leg.high=Math.max(leg.high,b.high);leg.low=Math.min(leg.low,b.low);
   const extreme=leg.side==='LONG'?leg.high:leg.low;
   leg.mfe=Math.abs(extreme-leg.price)/leg.price*100;
   leg.hit=leg.side==='LONG'?extreme>=leg.tp:extreme<=leg.tp;
   if(cross){
    legs.push(leg);if(legs.length>10)legs.shift();
    const near=legs.slice(1-o.crossCount),miss=legs.slice(-o.missCount);
    const prices=[...near.map(x=>x.price),b.close];
    const cluster=o.cluster&&prices.length===o.crossCount&&
      (Math.max(...prices)/Math.min(...prices)-1)*100<=o.spreadPct+1e-9&&near.every(x=>x.mfe<=o.excursionPct+1e-9);
    const failed=o.missed&&miss.length===o.missCount&&miss.every(x=>!x.hit);
    if(cluster||failed){
     const sample=cluster&&(!failed||near.length>=miss.length)?near:miss;
     zone={start:b.closeTime+1,high:Math.max(...sample.map(x=>x.high)),low:Math.min(...sample.map(x=>x.low)),
      reason:[cluster?'Giao cắt gần nhau':'',failed?'Chưa đạt TP1':''].filter(Boolean).join(' + '),blocked:0};
     zones.push(zone);
    }
   }
  }
  if(zone){
   b.zone=zone;
   const up=b.close>zone.high*(1+o.breakPct/100),down=b.close<zone.low*(1-o.breakPct/100);
   if(!up&&!down){
    if(signal){blocked++;zone.blocked++;}
    return null;
   }
   const side=up?'LONG':'SHORT';
   const valid=latest===side&&trend===side;
   if(!valid){if(signal){blocked++;zone.blocked++;}return null;}
   const release=cross||o.remember;
   Object.assign(zone,{end:b.closeTime+1,side,release:!!release});
   zone=null;leg=null;legs.length=0;
   if(!release){if(signal)blocked++;return null;}
   breakouts++;
   // Synthetic entries use only the breakout close and current OCC context.
   if(!cross)return {kind:'BREAKOUT',side,candleClose:b.close,crossPrice:b.occMid??b.close,triggerPrice:b.trigger??b.close};
  }
  if(cross)leg={price:b.close,side:signal.side,high:b.close,low:b.close,tp:liveTargets(b.close,signal.side,c).tp1};
  return signal;
 }
 return {observe,stats:()=>({zones,blocked,breakouts})};
}
export function summary(r){
 return {net:r.net,dd:r.dd,fees:r.fees,count:r.trades.length,sl:r.trades.filter(t=>t.type==='SL').length,
  reversals:r.trades.filter(t=>t.type==='Đảo chiều').length,blocked:r.filter?.blocked||0};
}
