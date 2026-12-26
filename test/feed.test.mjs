import test from 'node:test';
import assert from 'node:assert/strict';
import {BinanceFeed} from '../server-feed.mjs';
// Controlled test fixtures only. No network access and no fixture path in production.
const BASE = 1800000900000;
function fixture(symbol='BTCUSDT') {
  let now=BASE;
  const seen={trades:[],candles:[],states:[],marks:[]};
  const feed=new BinanceFeed({symbol,clock:()=>now,onTrade:x=>seen.trades.push(x),onCandle:(x,o)=>seen.candles.push([x,o]),onStatus:x=>seen.states.push(x),onMark:x=>seen.marks.push(x)});
  feed.lastClosed=BASE-1800000;
  const trade=(id=1,t=now)=>({e:'aggTrade',E:t,T:t,s:symbol,a:id,p:'50000'});
  const kline=(closed=false)=>({e:'kline',E:now,s:symbol,k:{s:symbol,i:'15m',x:closed,t:BASE-900000,T:BASE-1,o:'50000',c:'50001'}});
  return {feed,seen,trade,kline,advance:ms=>now+=ms};
}
test('buffered history never becomes a trade; live trade dedup and audit timestamps',()=>{
  const {feed,seen,trade,kline}=fixture();
  feed.consume(kline()); feed.consume(trade(1),false,BASE-1);
  assert.equal(seen.trades.length,0);
  feed.consume(trade(2),true,BASE);
  assert.equal(seen.trades.length,1);assert.equal(seen.trades[0].receivedAt,BASE);assert.equal(seen.trades[0].exchangeAt,BASE);
  feed.consume(trade(2));assert.equal(seen.trades.length,1);assert.equal(feed.healthy(),true);
});
test('closed candles are deduplicated and backfill is explicitly not live',()=>{
  const {feed,seen,trade,kline}=fixture();feed.consume(kline());feed.consume(trade());
  feed.consume(kline(true),false,BASE);feed.consume(kline(true),true,BASE);
  assert.equal(seen.candles.length,1);assert.equal(seen.candles[0][1].live,false);
  assert.equal(seen.candles[0][1].receivedAt,BASE);assert.equal(seen.candles[0][1].exchangeAt,BASE);
});
test('stale event cannot fill and health expires on controlled clock',()=>{
  const {feed,seen,trade,kline,advance}=fixture();feed.consume(kline());feed.consume(trade());advance(11000);
  assert.equal(feed.healthy(),false);feed.consume(trade(2,BASE));assert.equal(seen.trades.length,1);
});
test('wrong contract is rejected and gap does not emit a candle',()=>{
  const {feed,seen,kline}=fixture();assert.throws(()=>feed.consume({...kline(),s:'ETHUSDT'}),/Sai hợp đồng/);
  const d=kline(true);d.k.t+=900000;feed.consume(d);assert.equal(seen.candles.length,0);
});
test('HTTP 451 is visibly blocked and terminal without automatic regional bypass',async()=>{
  const original=globalThis.fetch;let requests=0;
  globalThis.fetch=async url=>{requests++;assert.equal(url,'https://fapi.binance.com/fapi/v1/time');return {ok:false,status:451};};
  const {feed,seen}=fixture();
  try {await feed.connect();assert.equal(requests,1);assert.equal(feed.state,'blocked');assert.equal(feed.manual,true);assert.equal(feed.retry,undefined);assert.match(seen.states.at(-1).message,/451/);}
  finally {feed.disconnect();globalThis.fetch=original;}
});
test('transient failure schedules bounded backoff and disconnect cancels retry',async()=>{
  const original=globalThis.fetch;globalThis.fetch=async()=>{throw new Error('temporary test failure');};
  const {feed}=fixture();
  try {await feed.connect();assert.equal(feed.state,'stale');assert.ok(feed.retry);assert.equal(feed.failures,1);feed.disconnect();assert.equal(feed.manual,true);assert.equal(feed.state,'disconnected');}
  finally {feed.disconnect();globalThis.fetch=original;}
});
test('WebSocket envelope is audited before downstream trade callback',async()=>{
  const oldFetch=globalThis.fetch,oldWS=globalThis.WebSocket;const order=[];let socket;
  globalThis.fetch=async url=>({ok:true,json:async()=>url.endsWith('/time')?{serverTime:BASE}:url.endsWith('/exchangeInfo')?{symbols:[{symbol:'BTCUSDT',contractType:'PERPETUAL',status:'TRADING',filters:[{filterType:'LOT_SIZE',stepSize:'0.001',minQty:'0.001'},{filterType:'MIN_NOTIONAL',notional:'100'},{filterType:'PRICE_FILTER',tickSize:'0.10'}]}]}:[[BASE-900000,'50000','50001','49999','50000','1',BASE-1]]});
  globalThis.WebSocket=class {constructor(url){assert.match(url,/^wss:\/\/fstream\.binance\.com\/market\/stream\?/);socket=this;queueMicrotask(()=>this.onopen?.());}close(){}};
  const f=new BinanceFeed({clock:()=>BASE,onRaw:x=>{order.push('raw');assert.equal(x.receivedAt,BASE);assert.equal(x.exchangeAt,BASE);},onTrade:()=>order.push('trade')});
  try {await f.connect();socket.onmessage({data:JSON.stringify({data:{e:'kline',E:BASE,s:'BTCUSDT',k:{i:'15m',x:false}}})});socket.onmessage({data:JSON.stringify({data:{e:'aggTrade',E:BASE,T:BASE,s:'BTCUSDT',a:4,p:'50000'}})});assert.deepEqual(order,['raw','raw','trade']);}
  finally {f.disconnect();globalThis.fetch=oldFetch;globalThis.WebSocket=oldWS;}
});
test('XAU live closed M15 emits once; provisional, duplicate and history events cannot create live signals',()=>{
  const {feed,seen,trade,kline}=fixture('XAUUSDT');
  feed.consume(kline());
  feed.consume(trade());
  assert.equal(seen.candles.length,0);
  assert.equal(seen.trades[0].symbol,'XAUUSDT');
  assert.equal(seen.states.at(-1).symbol,'XAUUSDT');
  assert.match(seen.states.at(-1).message,/XAUUSDT/);
  feed.consume(kline(true));
  feed.consume(kline(true));
  assert.equal(seen.candles.length,1);
  assert.equal(seen.candles[0][0].symbol,'XAUUSDT');
  assert.equal(seen.candles[0][1].live,true);

  const history=fixture('XAUUSDT');
  history.feed.consume(history.kline());
  history.feed.consume(history.trade());
  history.feed.consume(history.kline(true),false);
  history.feed.consume(history.kline(true),true);
  assert.equal(history.seen.candles.length,1);
  assert.equal(history.seen.candles[0][1].live,false);
});
test('per-symbol feed rejects cross-symbol outer and inner kline payloads before changing candle state',()=>{
  const {feed,seen,trade,kline}=fixture('XAUUSDT');
  assert.throws(()=>feed.consume({...trade(),s:'BTCUSDT'}),/Sai hợp đồng/);
  const wrongInner=kline(true);wrongInner.k.s='BTCUSDT';
  assert.throws(()=>feed.consume(wrongInner),/Sai hợp đồng/);
  assert.equal(seen.trades.length,0);
  assert.equal(seen.candles.length,0);
  assert.equal(feed.lastClosed,BASE-1800000);
});
test('feed accepts only exact uppercase USDT symbols before opening a connection',()=>{
  assert.equal(new BinanceFeed().symbol,'BTCUSDT');
  for(const symbol of ['xauusdt','XAUUSDC','XAUUSDT/other',' XAUUSDT',123,null,'USDT'])
    assert.throws(()=>new BinanceFeed({symbol}),/không hợp lệ/);
});
test('XAU TradFi bootstrap scopes REST, routed streams and metadata; retired socket events are ignored',async()=>{
  const oldFetch=globalThis.fetch,oldWS=globalThis.WebSocket;
  const requests=[],ready=[],trades=[],marks=[];let socket;
  globalThis.fetch=async url=>{
    requests.push(url);
    return {ok:true,json:async()=>url.endsWith('/time')?{serverTime:BASE}:url.endsWith('/exchangeInfo')?
      {symbols:[{symbol:'XAUUSDT',contractType:'TRADIFI_PERPETUAL',status:'TRADING',quoteAsset:'USDT',marginAsset:'USDT',filters:[
        {filterType:'LOT_SIZE',stepSize:'0.001',minQty:'0.001'},
        {filterType:'MIN_NOTIONAL',notional:'5'},
        {filterType:'PRICE_FILTER',tickSize:'0.01'}]}]}:
      [[BASE-900000,'3000','3001','2999','3000','1',BASE-1]]};
  };
  globalThis.WebSocket=class {
    constructor(url){
      assert.equal(url,'wss://fstream.binance.com/market/stream?streams=xauusdt@aggTrade/xauusdt@markPrice@1s/xauusdt@kline_15m');
      socket=this;queueMicrotask(()=>this.onopen?.());
    }
    close(){}
  };
  const feed=new BinanceFeed({symbol:'XAUUSDT',clock:()=>BASE,onReady:x=>ready.push(x),onTrade:x=>trades.push(x),onMark:x=>marks.push(x)});
  try {
    await feed.connect();
    assert.equal(ready.length,1);
    assert.equal(ready[0].symbol,'XAUUSDT');
    assert.equal(ready[0].contractType,'TRADIFI_PERPETUAL');
    assert.equal(feed.tickSize,'0.01');
    assert.ok(requests.includes('https://fapi.binance.com/fapi/v1/klines?symbol=XAUUSDT&interval=4h&limit=500'));
    assert.ok(requests.includes('https://fapi.binance.com/fapi/v1/klines?symbol=XAUUSDT&interval=15m&limit=1000'));
    assert.equal(requests.some(url=>url.includes('BTCUSDT')),false);
    const message=socket.onmessage;
    const emit=d=>message({data:JSON.stringify({data:d})});
    emit({e:'kline',E:BASE,s:'XAUUSDT',k:{s:'XAUUSDT',i:'15m',x:false}});
    emit({e:'aggTrade',E:BASE,T:BASE,s:'XAUUSDT',a:1,p:'3000'});
    emit({e:'markPriceUpdate',E:BASE,T:BASE+10000,s:'XAUUSDT',p:'3001',r:'0.001'});
    assert.equal(feed.healthy(),true);
    assert.equal(trades[0].symbol,'XAUUSDT');
    assert.equal(marks[0].symbol,'XAUUSDT');
    feed.disconnect();
    emit({e:'aggTrade',E:BASE,T:BASE,s:'XAUUSDT',a:2,p:'4000'});
    assert.equal(trades.length,1);
    assert.equal(feed.secondCandles.read(BASE/1000,0).candles[0].high,3000);
  } finally {feed.disconnect();globalThis.fetch=oldFetch;globalThis.WebSocket=oldWS;}
});

test('Live M15 uses the official OHLC including earlier wicks without sending provisional signals',()=>{
 const {feed,seen,trade,advance}=fixture('XAUUSDT');
 feed.lastClosed=BASE-900000;
 const update=(time,open,high,low,close,closed=false,exchangeAt=feed.now())=>feed.consume({
  e:'kline',s:'XAUUSDT',E:exchangeAt,k:{s:'XAUUSDT',i:'15m',x:closed,t:time,T:time+899999,
   o:String(open),h:String(high),l:String(low),c:String(close)}
 });
 update(BASE,100,110,97,104);
 feed.consume(trade());
 assert.deepEqual(feed.liveChartCandle(feed.now()),{time:BASE,closeTime:BASE+899999,
  open:100,high:110,low:97,close:104,closed:false});
 advance(500);
 update(BASE,100,112,96,105);
 update(BASE,100,101,98,100,false,BASE+1); // late revision
 update(BASE,100,103,99,106); // inconsistent high/close
 assert.equal(feed.liveChartCandle(feed.now()).high,112);
 assert.equal(seen.candles.length,0);assert.equal(feed.closedM15,null);
 advance(11000);
 assert.equal(feed.liveChartCandle(feed.now()),null);
 advance(888500); // rollover: newer partial may arrive before the previous final event
 const next=BASE+900000;
 update(next,102,105,98,103);
 feed.consume(trade(2,feed.now()));
 update(BASE,100,114,95,102,true);
 assert.deepEqual(feed.closedM15,{time:BASE,closeTime:next-1,open:100,high:114,low:95,close:102,closed:true});
 assert.equal(feed.liveChartCandle(feed.now()).time,next);
 assert.equal(seen.candles.length,1);
 feed.disconnect();
 assert.equal(feed.liveChartCandle(feed.now()),null);
});
test('non-BTC bootstrap requires verified USDT quote and margin assets and a supported trading contract',async()=>{
  const oldFetch=globalThis.fetch,oldWS=globalThis.WebSocket;
  globalThis.WebSocket=class {constructor(){queueMicrotask(()=>this.onopen?.());}close(){}};
  try {
    for(const attributes of [
      {quoteAsset:undefined},{marginAsset:undefined},{quoteAsset:'USDC'},
      {marginAsset:'BTC'},{contractType:'CURRENT_QUARTER'},{status:'SETTLING'}
    ]) {
      let ready=false;const states=[];
      globalThis.fetch=async url=>({ok:true,json:async()=>url.endsWith('/time')?{serverTime:BASE}:url.endsWith('/exchangeInfo')?
        {symbols:[{symbol:'XAUUSDT',contractType:'TRADIFI_PERPETUAL',status:'TRADING',quoteAsset:'USDT',marginAsset:'USDT',...attributes}]}:
        [[BASE-900000,'3000','3001','2999','3000','1',BASE-1]]});
      const feed=new BinanceFeed({symbol:'XAUUSDT',clock:()=>BASE,onReady:()=>{ready=true;},onStatus:x=>states.push(x)});
      try {
        await feed.connect();
        assert.equal(ready,false);
        assert.ok(states.some(x=>x.state==='blocked'&&/XAUUSDT/.test(x.message)));
      } finally {feed.disconnect();}
    }
  } finally {globalThis.fetch=oldFetch;globalThis.WebSocket=oldWS;}
});


test('One-second chart uses exchange trade time and all prices, including within-second wicks',()=>{
 const {feed,seen,advance}=fixture('XAUUSDT');
 const start=BASE/1000;
 advance(5000);
 const asTrade=(id,offset,price)=>({e:'aggTrade',E:BASE+5000,s:'XAUUSDT',a:id,T:BASE+offset,p:String(price)});
 // The chart can retain observed bootstrap trades, while execution still gets no buffered ticks.
 feed.consume(asTrade(1,100,40),false);
 assert.equal(seen.trades.length,0);
 feed.consume(asTrade(2,250,44));
 feed.consume(asTrade(3,900,42));
 feed.consume(asTrade(4,900,39));
 feed.consume(asTrade(5,3000,50));
 feed.consume(asTrade(6,50,36));
 feed.consume(asTrade(6,60,1)); // Duplicate id is ignored.
 feed.consume({e:'markPriceUpdate',s:'XAUUSDT',E:BASE+5000,p:'25'});
 assert.throws(()=>feed.consume({...asTrade(7,5000,100),s:'BTCUSDT'}),/Sai hợp đồng/);
 const bar={time:start,open:36,high:44,low:36,close:39};
 const next={time:start+3,open:50,high:50,low:50,close:50};
 assert.deepEqual(feed.secondCandles.read(start+5,0),{earliestTime:start,candles:[bar,next]});
 assert.deepEqual(feed.secondCandles.read(start+5,start+3),{earliestTime:start,candles:[next]});
 assert.deepEqual(feed.secondCandles.read(start+5,start+4),{earliestTime:start,candles:[]});
 assert.deepEqual(feed.secondCandles.read(start+902,0),{earliestTime:start+3,candles:[next]});
 // A newer bar can reuse the old slot without stale data resurfacing.
 advance(898000);
 feed.consume({...asTrade(8,903000,60),E:BASE+903000});
 assert.deepEqual(feed.secondCandles.read(start+903,0),{earliestTime:start+903,candles:[
  {time:start+903,open:60,high:60,low:60,close:60}
 ]});
 assert.deepEqual(feed.secondCandles.read(start+1803,0),{earliestTime:null,candles:[]});
});

test('Warmup grants a full observation window instead of reconnecting after one second',()=>{
 const {feed,advance}=fixture('POPCATUSDT');const retries=[];
 feed.liveWatchStarted=BASE;feed.lastReceive=0;feed.lastTradeTime=0;feed.lastMarketTime=0;
 feed.reconnect=reason=>retries.push(reason);
 advance(1000);feed.checkFreshness();assert.equal(retries.length,0);
 advance(9000);feed.checkFreshness();assert.equal(retries.length,0);
 advance(1);feed.checkFreshness();assert.equal(retries.length,1);
 assert.match(retries[0],/WebSocket/);assert.equal(feed.healthy(),false);
});
test('Quiet symbols retain the socket while marks arrive, stay ineligible and recover on fresh data',()=>{
 const {feed,seen,trade,kline,advance}=fixture('POPCATUSDT');const retries=[];
 feed.liveWatchStarted=BASE;feed.reconnect=reason=>retries.push(reason);
 feed.consume(kline());feed.consume(trade());
 advance(11000);
 feed.consume({e:'markPriceUpdate',E:BASE+11000,s:'POPCATUSDT',p:'1'});
 feed.checkFreshness();
 assert.equal(feed.state,'waiting');assert.equal(feed.healthy(),false);assert.equal(retries.length,0);
 feed.checkFreshness();assert.equal(seen.states.filter(s=>s.state==='waiting').length,1);
 feed.consume(kline(true));assert.equal(seen.candles.at(-1)[1].live,false);
 feed.consume(trade(2));assert.equal(feed.state,'live');assert.equal(feed.healthy(),true);
 advance(11000);feed.checkFreshness();assert.equal(retries.length,1);
});
