// Build exchange-side USDT perpetual protection after a VERIFIED entry fill.
// Pure planning only; no network transmission.
import {validateLiveConfig,splitTakeProfitLots,roundTick,liveTargets} from './futures-sizing.mjs';
export function protectionRequests({symbol='BTCUSDT',side,entryPrice,filledQty,stepSize,tickSize,clientPrefix,adoptedPlan=null},settings){
 const c=validateLiveConfig(settings);
 if(!['LONG','SHORT'].includes(side)||!/^[A-Z0-9]{2,20}USDT$/.test(symbol))throw Error('Invalid direction or symbol');
 if(!/^OCC(?:BTC|M)-[A-Za-z0-9_-]{1,25}$/.test(clientPrefix||''))throw Error('Invalid client prefix');
 if(!Number.isFinite(filledQty)||filledQty<=0||!Number.isFinite(entryPrice)||entryPrice<=0)throw Error('Missing verified fill');
 const levels=liveTargets(entryPrice,side,c);
 let qtys=splitTakeProfitLots(filledQty,stepSize,c);
 if(adoptedPlan){
  qtys=[...(adoptedPlan.quantities??qtys)];
  const minimum=Math.max(stepSize,adoptedPlan.minQty);
  if(qtys.length!==3||qtys.some(q=>!Number.isFinite(q)||q<0)||Math.abs(qtys.reduce((a,b)=>a+b,0)-filledQty)>stepSize*1e-6)throw Error('Khối lượng TP tiếp quản chưa khớp vị thế');
  for(let i=0;i<2;i++)if(qtys[i]<minimum){qtys[2]=Number((qtys[2]+qtys[i]).toFixed(12));qtys[i]=0;}
  if(qtys[2]>0&&qtys[2]<minimum){
   const prev=qtys[1]>=minimum?1:qtys[0]>=minimum?0:-1;
   if(prev<0)throw Error('Khối lượng vị thế chưa đủ mức tối thiểu cho lệnh TP');
   qtys[2]=Number((qtys[prev]+qtys[2]).toFixed(12));qtys[prev]=0;
  }
 }else if(qtys.some(x=>x<stepSize))throw Error('TP quantity falls below step size');
 const closeSide=side==='LONG'?'SELL':'BUY';
 const common={algoType:'CONDITIONAL',symbol,side:closeSide,positionSide:'BOTH',workingType:'CONTRACT_PRICE'};
 const stop={...common,type:'STOP_MARKET',closePosition:'true',
  triggerPrice:String(roundTick(adoptedPlan?.stopPrice??levels.stop,tickSize,side==='LONG'?'down':'up')),clientAlgoId:clientPrefix+'-SL'};
 const vals=[levels.tp1,levels.tp2,levels.tp3];
 const tps=vals.map((price,i)=>({...common,type:'TAKE_PROFIT_MARKET',reduceOnly:'true',
  quantity:String(qtys[i]),triggerPrice:String(roundTick(price,tickSize,side==='LONG'?'up':'down')),
  clientAlgoId:clientPrefix+'-TP'+(i+1)})).filter((_,i)=>qtys[i]>0);
 return Object.freeze({stop,tps,qtys});
}
