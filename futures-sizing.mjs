// BTCUSDT live sizing and exchange-price quantization, independent of API.
const finite=(v,name)=>{const n=Number(v);if(!Number.isFinite(n))throw Error('Invalid '+name);return n;};
export const defaultLiveConfig=Object.freeze({side:'BOTH',marginUSDT:20,leverage:5,
 slPercent:1,tpMode:'Percent',tp1Val:1,tp2Val:2,tp3Val:3,tp1Qty:33,tp2Qty:33,reverseOnSignal:false,stepStopEnabled:false,stepStopBufferPct:0,
 continuationEnabled:false,continuationMarginUSDT:20,continuationMaxAdds:2,
 entryMode:'MARKET',limitBasis:'OCC_CROSS',limitOffsetPct:0.05,limitWaitSeconds:90});
export function validateLiveConfig(value){
 const c={...defaultLiveConfig,...value};
 if(typeof c.continuationEnabled!=='boolean')throw Error('Tiếp diễn phải là ON hoặc OFF');
 for(const key of ['continuationMarginUSDT','continuationMaxAdds']){
  const raw=String(c[key]).trim().replace(',','.');
  if(!raw)throw Error('Thiếu cấu hình tiếp diễn');
  c[key]=finite(raw,key);
 }
 if(c.continuationMarginUSDT<=0||c.continuationMarginUSDT>1000||!Number.isInteger(c.continuationMaxAdds)||c.continuationMaxAdds<1||c.continuationMaxAdds>10)
  throw Error('Tiếp diễn: ký quỹ trên 0 đến 1.000 USDT, số lần thêm từ 1 đến 10');
 const rawBuffer=String(c.stepStopBufferPct).trim().replace(',','.');
 if(rawBuffer==='')throw Error('Khoảng đệm SL không được để trống');
 c.stepStopBufferPct=finite(rawBuffer,'stepStopBufferPct');
 if(c.stepStopBufferPct<0||c.stepStopBufferPct>=100)throw Error('Khoảng đệm SL phải từ 0 đến dưới 100%');
 if(typeof c.reverseOnSignal!=='boolean')throw Error('Invalid OCC reversal toggle');
 if(typeof c.stepStopEnabled!=='boolean')throw Error('Dời SL theo TP phải là ON hoặc OFF');
 if(!['BOTH','LONG','SHORT'].includes(c.side)||!['Percent','Points'].includes(c.tpMode)||
 !['MARKET','LIMIT_PULLBACK'].includes(c.entryMode)||!['OCC_CROSS','M15_CLOSE','OCC_TRIGGER'].includes(c.limitBasis))
 throw Error('Invalid side/TP/entry mode');
 for(const k of ['marginUSDT','leverage','slPercent','tp1Val','tp2Val','tp3Val','tp1Qty','tp2Qty','limitOffsetPct','limitWaitSeconds'])c[k]=finite(c[k],k);
 if(c.marginUSDT<=0||c.marginUSDT>1000||!Number.isInteger(c.leverage)||c.leverage<1||c.leverage>20||
 c.slPercent<=0||c.slPercent>10||[c.tp1Val,c.tp2Val,c.tp3Val].some(x=>x<=0)||
 c.tp1Qty<=0||c.tp2Qty<=0||c.tp1Qty+c.tp2Qty>=100||
 c.limitOffsetPct<0.01||c.limitOffsetPct>1||!Number.isInteger(c.limitWaitSeconds)||
 c.limitWaitSeconds<30||c.limitWaitSeconds>180)throw Error('Outside allowed BTC Futures settings');
 if(c.stepStopEnabled&&!(c.tp1Val<c.tp2Val&&c.tp2Val<c.tp3Val))
  throw Error('Dời SL theo TP yêu cầu khoảng giá tăng dần TP1 < TP2 < TP3.');
 return c;
}
const digits=value=>{
 const [mantissa,exponent=0]=String(value).split('e');
 return Math.max(0,(mantissa.split('.')[1]||'').length-Number(exponent));
};
// Use integer lots for allocation so TP3 closes every lot left after TP1/TP2.
export function splitTakeProfitLots(qty,step,{tp1Qty,tp2Qty}){
 const lots=Math.round(qty/step),places=digits(step);
 const quantity=units=>Number((units*step).toFixed(places));
 if(!(qty>0&&step>0)||places>12||!Number.isSafeInteger(lots)||quantity(lots)!==qty)
  throw Error('Filled quantity cannot be expressed exactly in Binance lot steps');
 const part=percent=>{
  const [mantissa,exponent=0]=String(percent).split('e');
  const decimals=(mantissa.split('.')[1]||'').length-Number(exponent);
  const units=BigInt(lots)*BigInt(mantissa.replace('.',''));
  return Number(decimals>=0?units/(100n*10n**BigInt(decimals)):units*10n**BigInt(-decimals)/100n);
 };
 const first=part(tp1Qty),second=part(tp2Qty);
 return [first,second,lots-first-second].map(quantity);
}
export function floorStep(v,step){
 v=finite(v,'size');step=finite(step,'step');
 if(v<0||step<=0)throw Error('Invalid size/step');
 return Number((Math.floor(v/step+1e-9)*step).toFixed(Math.min(12,digits(step))));
}
export function roundTick(price,tick,direction){
 price=finite(price,'price');tick=finite(tick,'tick');
 if(price<=0||tick<=0||!['up','down'].includes(direction))throw Error('Invalid tick');
 const n=direction==='up'?Math.ceil(price/tick-1e-9):Math.floor(price/tick+1e-9);
 return Number((n*tick).toFixed(Math.min(12,digits(tick))));
}
export function liveTargets(entry,side,c){
 const dir=side==='LONG'?1:-1;
 const tp=v=>c.tpMode==='Percent'?entry*(1+dir*v/100):entry+dir*v;
 return {stop:entry*(1-dir*c.slPercent/100),tp1:tp(c.tp1Val),tp2:tp(c.tp2Val),tp3:tp(c.tp3Val)};
}
export function sizeBTC({entry,availableUSDT,step,minQty,minNotional,maxQty=Infinity},settings){
 const c=validateLiveConfig(settings);
 if(!Number.isFinite(entry)||entry<=0||!Number.isFinite(availableUSDT)||availableUSDT<c.marginUSDT)
  throw Error('Insufficient available USDT or invalid entry');
 const notional=c.marginUSDT*c.leverage;
 const qty=floorStep(notional/entry,step);
 if(qty<minQty||qty*entry<minNotional)throw Error('Order smaller than Binance minimum qty/notional');
 if(Number.isFinite(maxQty)&&qty>maxQty)throw Error('Order larger than Binance maximum quantity');
 const legs=splitTakeProfitLots(qty,step,c);
 if(legs.some(x=>x<minQty))throw Error('Each of TP1/TP2/TP3 must meet Binance minimum BTC quantity. Increase margin or leverage.');
 return {notional,qty,legs};
}

/**
 * Read-only preflight for the three BTCUSDT TP legs. Identical lot rounding and
 * min-qty checks to the live entry path. Price/filters must be fresh exchange data.
 * A quote-based estimate cannot guarantee Binance acceptance at future prices.
 */
export function previewLiveSizing(settings,filters,price,availableUSDT){
 let config;
 try{config=validateLiveConfig(settings);}
 catch(e){return {status:'invalid',message:'Cấu hình không hợp lệ: '+e.message};}
 if(!(Number(price)>0)||!Number.isFinite(Number(price))||
    !(Number(filters?.stepSize)>0)||!(Number(filters?.minQty)>0)||
    !Number.isFinite(Number(filters?.minNotional))){
  return {status:'unavailable',message:'Chưa thể kiểm tra khối lượng: cần giá BTCUSDT trực tiếp và quy tắc khối lượng Binance.'};
 }
 const p=Number(price),step=Number(filters.stepSize),minQty=Number(filters.minQty),
  minNotional=Number(filters.minNotional);
 const attempt=m=>{
  try{return sizeBTC({entry:p,availableUSDT:1000,step,minQty,minNotional,
    maxQty:Number(filters.maxQty)>0?Number(filters.maxQty):Infinity},
   {...config,marginUSDT:m});}
  catch{return null;}
 };
 // Search exact cent values in the configurable 0.01–1000 USDT margin range.
 const highPlan=attempt(1000);
 if(!highPlan)return {status:'invalid',price:p,minQty,step,
  message:'Không thể chia đủ 3 TP hợp lệ ngay cả với ký quỹ 1.000 USDT ở đòn bẩy hiện tại. Cần xem lại tỷ lệ TP.'};
 let low=1,high=100000;
 while(low<high){
  const mid=Math.floor((low+high)/2);
  if(attempt(mid/100))high=mid;else low=mid+1;
 }
 const minimumMarginUSDT=low/100,plan=attempt(config.marginUSDT);
 const fmt=v=>v.toLocaleString('vi-VN',{maximumFractionDigits:2});
 if(!plan)return {status:'invalid',price:p,minQty,step,
  minimumMarginUSDT,quantityBTC:0,legsBTC:[],
  message:'Ký quỹ '+fmt(config.marginUSDT)+' USDT quá nhỏ để chia đủ TP1/TP2/TP3 (mỗi TP tối thiểu '+minQty+' BTC). Với giá BTC hiện tại và đòn bẩy '+config.leverage+'x, cần ký quỹ tối thiểu khoảng '+fmt(minimumMarginUSDT)+' USDT; mức này có thể thay đổi theo giá.'};
 if(Number.isFinite(Number(availableUSDT))&&Number(availableUSDT)<config.marginUSDT)
  return {status:'invalid',price:p,minQty,step,minimumMarginUSDT,
   quantityBTC:plan.qty,legsBTC:plan.legs,
   message:'Số dư khả dụng '+fmt(Number(availableUSDT))+' USDT nhỏ hơn ký quỹ/lệnh '+fmt(config.marginUSDT)+' USDT.'};
 return {status:'valid',price:p,minQty,step,minimumMarginUSDT,
  quantityBTC:plan.qty,legsBTC:plan.legs,
  message:'Đủ khối lượng dự kiến: '+plan.qty+' BTC (TP1 '+plan.legs[0]+', TP2 '+plan.legs[1]+', TP3 '+plan.legs[2]+'). Kiểm tra lại tại thời điểm đặt lệnh.'};
}

export function bufferedEntryStop(entry,side,buffer=0){
 const pct=Number(String(buffer).trim().replace(',','.'));
 if(!Number.isFinite(pct)||pct<0||pct>=100)throw Error('Khoảng đệm SL không hợp lệ');
 return Number(entry)*(1+(side==='LONG'?-1:1)*pct/100);
}
