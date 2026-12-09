// Display-only OHLC of observed aggTrades. The exchange trade time selects the bucket.
export const SECOND_CANDLE_WINDOW=900;

export class SecondCandles {
 constructor(){
  this.slots=new Array(SECOND_CANDLE_WINDOW);
 }

 add(price,time,id){
  if(!Number.isFinite(price)||price<=0||!Number.isSafeInteger(time)||time<0||!Number.isSafeInteger(id)||id<0)return;
  const second=Math.floor(time/1000);
  const slot=second%SECOND_CANDLE_WINDOW;
  const bar=this.slots[slot];
  if(!bar||bar.time<second){
   this.slots[slot]={time:second,open:price,high:price,low:price,close:price,
    firstTime:time,firstId:id,lastTime:time,lastId:id};
   return;
  }
  if(bar.time!==second)return;
  bar.high=Math.max(bar.high,price);
  bar.low=Math.min(bar.low,price);
  if(time<bar.firstTime||(time===bar.firstTime&&id<bar.firstId)){
   bar.open=price;bar.firstTime=time;bar.firstId=id;
  }
  if(time>bar.lastTime||(time===bar.lastTime&&id>bar.lastId)){
   bar.close=price;bar.lastTime=time;bar.lastId=id;
  }
 }

 read(serverTime,since){
  const candles=[];
  let earliestTime=null;
  for(let second=Math.max(0,serverTime-SECOND_CANDLE_WINDOW+1);second<=serverTime;second++){
   const bar=this.slots[second%SECOND_CANDLE_WINDOW];
   if(!bar||bar.time!==second)continue;
   earliestTime??=second;
   if(second<since)continue;
   const {time,open,high,low,close}=bar;
   candles.push({time,open,high,low,close});
  }
  return {earliestTime,candles};
 }
}
