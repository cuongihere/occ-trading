// Closed M15 retests of the previously known OCC band. No intrabar lookahead.
export class OCCContinuation {
 constructor(){this.reset();}
 reset(){this.side=null;this.away=false;this.lastTime=null;}
 observe(bar,{previous,current,cross,live,eligible,symbol,observedAt}){
  if(!previous||!current||current.time!==bar.time||this.lastTime!==null&&bar.time<=this.lastTime)return null;
  const contiguous=this.lastTime===null||bar.time===this.lastTime+900000;
  this.lastTime=bar.time;
  const direction=x=>x.closeSeries>x.openSeries?'LONG':x.closeSeries<x.openSeries?'SHORT':null;
  const side=direction(previous);
  if(!live||!contiguous||cross||!side||direction(current)!==side){this.side=side;this.away=false;return null;}
  if(this.side!==side){this.side=side;this.away=false;}
  const {open,high,low,close}=bar;
  if(![open,high,low,close].every(x=>Number.isFinite(x)&&x>0)||high<Math.max(open,close)||low>Math.min(open,close)||high<=low){this.away=false;return null;}
  const lower=Math.min(previous.openSeries,previous.closeSeries),upper=Math.max(previous.openSeries,previous.closeSeries);
  const detached=side==='SHORT'?high<lower:low>upper;
  if(detached){this.away=true;return null;}
  const armed=this.away;this.away=false;
  const rejected=side==='SHORT'?high>=lower&&close<lower&&close<open&&(high-Math.max(open,close))/(high-low)>=.25:
   low<=upper&&close>upper&&close>open&&(Math.min(open,close)-low)/(high-low)>=.25;
  if(!armed||!rejected)return null;
  return Object.freeze({id:`CONT:${symbol}:${bar.time}:${side}`,kind:'CONTINUATION',symbol,side,
   time:bar.closeTime+1,barTime:bar.time,observedAt,eligible,candleClose:close,
   triggerPrice:side==='SHORT'?lower:upper,crossPrice:(lower+upper)/2,
   openSeries:previous.openSeries,closeSeries:previous.closeSeries});
 }
}
