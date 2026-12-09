import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {BtcMarketQuote} from './btc-market-quote.mjs';
import {MarketQuoteStream} from './market-quote-stream.mjs';
import {BrowserFutures} from './futures-browser-service.mjs';
import {UnifiedPortfolio} from './unified-portfolio.mjs';
import {H4,M15} from './occ-signal-engine.mjs';

const vault=()=>({exists:()=>false,load:()=>null,save:()=>{},delete:()=>{}});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const start=120000*H4;
const bar=(time,period,close=100)=>[
 time,'100',String(Math.max(100,close)),String(Math.min(100,close)),String(close),'0',time+period-1
];
const asCandle=b=>({time:b[0],open:Number(b[1]),close:Number(b[4]),closeTime:b[6]});
const h4=Array.from({length:36},(_,i)=>bar(start+(i-32)*H4,H4));
const history=Array.from({length:50},(_,i)=>bar(start+i*M15,M15));

async function fixture(t,{symbols=['XAUUSDT'],onMarketQuote,entryComparisons}={}){
 const dir=mkdtempSync(join(tmpdir(),'occ-realtime-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 let now=history.at(-1)[6]+1000;
 const created=new Map(),entries=[];
 const btc=new BrowserFutures({dataDir:dir,credentialVault:vault()});
 const p=new UnifiedPortfolio({dataDir:dir,btc,clock:()=>now,onMarketQuote,entryComparisons,
  publicGet:async(path,params={})=>{
   if(path==='/fapi/v1/exchangeInfo')return {symbols:symbols.map(symbol=>({
    symbol,contractType:'TRADIFI_PERPETUAL',status:'TRADING',quoteAsset:'USDT',marginAsset:'USDT'
   }))};
   if(path==='/fapi/v1/ticker/price')return {symbol:params.symbol,price:'100'};
   throw Error('Unexpected REST market request: '+path);
  },
  feedFactory:callbacks=>{
   const feed={callbacks,state:'disconnected',live:false,generation:0,connectCount:0,disconnectCount:0,
    connect(){this.connectCount++;this.state='connecting';return Promise.resolve();},
    disconnect(){this.disconnectCount++;this.state='disconnected';this.live=false;},
    healthy(){return this.live;},now(){return now;}
   };
   created.set(callbacks.symbol,feed);return feed;
  }
 });
 for(const symbol of symbols){
  await p.add(symbol);
  const peer=p.get(symbol);
  peer.signal=async(signal,healthy,quoteProvider)=>{
   entries.push({symbol,signal,healthy,quote:typeof quoteProvider==='function'?quoteProvider():null});
  };
 }
 const prime=(symbol='XAUUSDT',candles=history)=>{
  const feed=created.get(symbol);
  assert.ok(feed,'startFeeds must create a market feed');
  feed.callbacks.onReady({h4,m15:candles,now,stepSize:.001,minQty:.001,minNotional:5,tickSize:.01});
  feed.live=true;feed.state='live';
  feed.callbacks.onStatus({state:'live',message:'test feed ready'});
  feed.callbacks.onTrade({symbol,price:100,time:now,id:1,receivedAt:now,exchangeAt:now});
  return feed;
 };
 const emit=(symbol='XAUUSDT',index=50,close=101,{live=true}={})=>{
  const candle=bar(start+index*M15,M15,close);
  now=candle[6]+100;
  const feed=created.get(symbol);
  feed.callbacks.onTrade({symbol,price:close,time:now,id:index+1,receivedAt:now,exchangeAt:now});
  feed.callbacks.onCandle(asCandle(candle),{live,observedAt:now,receivedAt:now,exchangeAt:now});
  return candle;
 };
 const advance=ms=>{now+=ms;};
 return {p,btc,created,entries,prime,emit,advance,getNow:()=>now};
}

test('Peer market feeds start and warm while every AUTO remains OFF',async t=>{
 const {p,created,prime,entries}=await fixture(t,{symbols:['XAUUSDT','XAGUSDT']});
 await p.startFeeds();await p.startFeeds();
 for(const symbol of ['XAUUSDT','XAGUSDT']){
  assert.equal(created.get(symbol).connectCount,1,'Starting twice must not create duplicate streams');
  prime(symbol);
  assert.equal(p.engines.get(symbol).ready,true);
  assert.equal(p.get(symbol).armed,false);
 }
 assert.equal(entries.length,0);
});

test('Lightweight live and second charts read Last and exact tick size from the selected symbol only',async t=>{
 const {p,prime,getNow,advance}=await fixture(t,{symbols:['XAUUSDT','NEARUSDT']});
 p.startFeeds();
 const quotes=[['XAUUSDT','0.10000000',4001.1],['NEARUSDT','0.00001000',2.34987]];
 for(const [symbol,tickSize,price] of quotes){
  const feed=prime(symbol);feed.tickSize=tickSize;
  feed.callbacks.onTrade({symbol,price,id:2,time:getNow(),receivedAt:getNow(),exchangeAt:getNow()});
 }
 p.publicGet=()=>{throw Error('Live charts may only use the local public feed');};
 for(const [symbol,tickSize,price] of quotes){
  const live=p.chartLiveSnapshot(symbol),seconds=p.secondCandleSnapshot(symbol);
  for(const chart of [live,seconds]){
   assert.equal(chart.symbol,symbol);assert.equal(chart.tickSize,tickSize);
   assert.equal(chart.lastPrice,price);assert.equal(chart.lastExchangeAt,getNow());
  }
  assert.equal(live.serverTime,getNow());assert.equal(seconds.serverTime,Math.floor(getNow()/1000));
 }
 advance(5001);
 assert.equal(p.chartLiveSnapshot('NEARUSDT').lastPrice,null);
 assert.equal(p.secondCandleSnapshot('XAUUSDT').live,false);
});

test('Early comparison observes each public feed and a failed observer cannot affect AUTO',async t=>{
 const events=new Map(),released=[];
 const entryComparisons={forSymbol(symbol){
  const seen=[];events.set(symbol,seen);
  return {resume:now=>seen.push(['resume',now]),interrupt:()=>seen.push(['gap']),skip:()=>{},
   trade:(trade,basis)=>seen.push(['trade',trade,basis]),
   close:(bar,signal)=>{seen.push(['close',bar,signal]);if(symbol==='XAUUSDT')throw Error('test observer failure');}};
 },release:symbol=>released.push(symbol)};
 t.mock.method(console,'error',()=>{});
 const {p,prime,emit,entries}=await fixture(t,{symbols:['XAUUSDT','XAGUSDT'],entryComparisons});
 p.startFeeds();prime('XAUUSDT');prime('XAGUSDT');
 for(const [symbol,seen] of events){
  assert.equal(seen[0][0],'resume');
  assert.equal(seen[1][0],'trade');assert.equal(seen[1][1].symbol,symbol);
  assert.equal(seen[1][2].triggerPrice,100);
 }
 p.get('XAUUSDT').armed=true;
 emit('XAUUSDT',50,103);emit('XAGUSDT',50,101);await p.lock;
 assert.deepEqual(entries.map(e=>e.symbol),['XAUUSDT']);
 assert.equal(events.get('XAUUSDT').find(e=>e[0]==='close')[2].side,'LONG');
 assert.equal(events.get('XAGUSDT').find(e=>e[0]==='close')[2].side,'LONG');
 p.stopFeeds();
 assert.deepEqual(released.sort(),['XAGUSDT','XAUUSDT']);
});

test('AUTO cannot arm a peer until its candle engine and live feed are ready',async t=>{
 const {p,prime,created}=await fixture(t);
 const peer=p.get('XAUUSDT');
 let arms=0;
 p.btc.api={key:'fixture-key',secret:'fixture-secret'};peer.api=p.btc.api;
 peer.environment='production';
 peer.inspect=async()=>({symbol:peer.symbol,canTrade:true,dualSidePosition:false,positionSourcesAgree:true,
  positionBTC:0,accountPositionBTC:0,openOrders:0,openAlgos:0,marginType:'ISOLATED',leverage:peer.config.leverage});
 peer.arm=async()=>{arms++;peer.armed=true;};
 await p.enable('XAUUSDT','CHAP NHAN XAUUSDT FUTURES');
 assert.equal(arms,0);assert.ok(peer.autoEnableRequest);
 await p.startFeeds();
 prime();created.get('XAUUSDT').live=false;peer.autoEnableRequest.retryAt=0;
 await p.pollLimits();assert.equal(arms,0);
 created.get('XAUUSDT').live=true;peer.autoEnableRequest.retryAt=0;
 await p.pollLimits();
 assert.equal(arms,1);
 assert.equal(peer.armed,true);
});

test('A fresh closed peer candle dispatches immediately and a duplicate cannot place another entry',async t=>{
 const {p,prime,emit,entries}=await fixture(t);
 await p.startFeeds();prime();p.get('XAUUSDT').armed=true;
 emit();await p.lock;
 assert.equal(entries.length,1,'The websocket callback must dispatch without a REST scan tick');
 assert.equal(entries[0].symbol,'XAUUSDT');
 assert.equal(entries[0].signal.side,'LONG');
 assert.equal(entries[0].signal.eligible,true);
 assert.equal(entries[0].quote?.symbol,'XAUUSDT','The execution quote must use the same symbol');
 emit();await p.lock;
 assert.equal(entries.length,1);
});

test('A candle observed with AUTO OFF is never replayed after AUTO is enabled',async t=>{
 const {p,prime,emit,entries}=await fixture(t);
 await p.startFeeds();prime();
 emit();await p.lock;
 assert.equal(entries.length,0);
 p.get('XAUUSDT').armed=true;
 emit();await p.lock;
 assert.equal(entries.length,0,'Enabling does not turn an already consumed candle into a new signal');
 emit('XAUUSDT',51,99);await p.lock;
 assert.equal(entries.length,1);
 assert.equal(entries[0].signal.side,'SHORT');
});

test('Historical catch-up affects the indicator but cannot become a live entry',async t=>{
 const {p,prime,emit,entries}=await fixture(t);
 await p.startFeeds();prime();p.get('XAUUSDT').armed=true;
 emit('XAUUSDT',50,101,{live:false});await p.lock;
 emit('XAUUSDT',50,101);await p.lock;
 assert.equal(entries.length,0);
 emit('XAUUSDT',51,99);await p.lock;
 assert.equal(entries.length,1);
 assert.equal(entries[0].signal.side,'SHORT');
});

test('Unfinished candles never dispatch an entry',async t=>{
 const {p,prime,created,entries,getNow}=await fixture(t);
 await p.startFeeds();prime();p.get('XAUUSDT').armed=true;
 const feed=created.get('XAUUSDT'),unfinished=asCandle(bar(start+50*M15,M15,101));
 // The transport normally filters this first; the engine remains a second guard.
 try{feed.callbacks.onCandle(unfinished,{live:true,observedAt:getNow()});}catch{}
 await p.lock;
 assert.equal(entries.length,0);
});

test('A fresh signal waits for an active monitor and executes once instead of being lost as busy',async t=>{
 const {p,prime,emit,entries}=await fixture(t);
 await p.startFeeds();prime();
 const peer=p.get('XAUUSDT'),started=deferred(),release=deferred();
 peer.api={close(){}};
 peer.armed=true;
 peer.monitor=async()=>{peer.busy=true;started.resolve();try{await release.promise;}finally{peer.busy=false;}};
 const maintenance=p.runMaintenance('XAUUSDT','monitor');
 await started.promise;
 emit();
 assert.equal(entries.length,0);
 release.resolve();
 await maintenance;await p.lock;
 assert.equal(entries.length,1);
 assert.equal(entries[0].signal.side,'LONG');
});

for(const change of ['AUTO OFF','AUTO OFF then ON','feed stale','feed reconnected','signal expired']){
 test('A queued signal is revalidated when '+change,async t=>{
  const {p,prime,emit,entries,created,advance}=await fixture(t);
  await p.startFeeds();prime();
  const peer=p.get('XAUUSDT'),started=deferred(),release=deferred();
  peer.api={close(){}};
  peer.armed=true;
  peer.monitor=async()=>{peer.busy=true;started.resolve();try{await release.promise;}finally{peer.busy=false;}};
  const maintenance=p.runMaintenance('XAUUSDT','monitor');
  await started.promise;
  emit();
  if(change==='AUTO OFF'||change==='AUTO OFF then ON')peer.disarm();
  if(change==='AUTO OFF then ON')peer.armed=true;
  if(change==='feed stale')created.get('XAUUSDT').live=false;
  if(change==='feed reconnected')created.get('XAUUSDT').generation++;
  if(change==='signal expired')advance(121000);
  release.resolve();await maintenance;await p.lock;
  assert.equal(entries.length,0,'Changed execution conditions must cancel the queued signal');
 });
}

test('Repeated maintenance timers do not accumulate duplicate work ahead of signals',async t=>{
 const {p,prime,emit,entries}=await fixture(t);
 await p.startFeeds();prime();
 const peer=p.get('XAUUSDT'),started=deferred(),release=deferred();
 peer.api={close(){}};
 let monitors=0;
 peer.armed=true;
 peer.monitor=async()=>{monitors++;peer.busy=true;started.resolve();try{await release.promise;}finally{peer.busy=false;}};
 const first=p.runMaintenance('XAUUSDT','monitor');await started.promise;
 const second=p.runMaintenance('XAUUSDT','monitor');
 emit();release.resolve();
 await Promise.all([first,second]);await p.lock;
 assert.equal(monitors,1);
 assert.equal(entries.length,1);
});

test('Explicit market shutdown disconnects feeds and clears live indicator and quote state',async t=>{
 const {p,prime,created,entries}=await fixture(t);
 await p.startFeeds();prime();p.get('XAUUSDT').armed=true;
 const old=created.get('XAUUSDT');
 await p.detach({stopMarket:true});
 assert.equal(old.disconnectCount,1);
 assert.equal(p.get('XAUUSDT').armed,false);
 assert.equal(p.feeds.size,0);
 assert.equal(p.engines.size,0);
 assert.equal(p.marketQuotes.size,0);
 assert.equal(entries.length,0);
});

test('A rejected detach leaves active public feeds and AUTO state intact',async t=>{
 const {p,prime,created}=await fixture(t);
 await p.startFeeds();prime();
 const peer=p.get('XAUUSDT'),feed=created.get('XAUUSDT'),engine=p.engines.get('XAUUSDT');
 peer.armed=true;peer.pendingLimit={clientId:'known-pending-limit'};
 await assert.rejects(()=>p.detach({stopMarket:true}),/LIMIT/);
 assert.equal(feed.disconnectCount,0,'A failed disconnect must not stop market data');
 assert.equal(peer.armed,true);
 assert.equal(p.feeds.get('XAUUSDT'),feed);
 assert.equal(p.engines.get('XAUUSDT'),engine);
});

test('Restarted peer feeds ignore late callbacks from a disconnected stream',async t=>{
 const {p,prime,created,emit,entries}=await fixture(t);
 await p.startFeeds();prime();
 const old=created.get('XAUUSDT');
 await p.detach({stopMarket:true});await p.startFeeds();prime();
 const fresh=created.get('XAUUSDT'),engine=p.engines.get('XAUUSDT');
 assert.notEqual(fresh,old);
 p.get('XAUUSDT').armed=true;
 old.callbacks.onStatus({state:'stale',message:'late event from disconnected stream'});
 old.callbacks.onReady({h4,m15:history,now:history.at(-1)[6]+1000});
 assert.equal(p.engines.get('XAUUSDT'),engine);
 assert.equal(p.marketStatus('XAUUSDT').ready,true);
 emit();await p.lock;
 assert.equal(entries.length,1);
 assert.equal(entries[0].signal.side,'LONG');
});

test('Credential disconnect preserves ready market feeds and reconnect does not silently arm AUTO',async t=>{
 const {p,prime,created,entries}=await fixture(t);
 await p.startFeeds();prime();
 const peer=p.get('XAUUSDT'),feed=created.get('XAUUSDT'),engine=p.engines.get('XAUUSDT');
 let closes=0;
 peer.api={close(){closes++;}};peer.armed=true;
 await p.detach();
 assert.equal(closes,1);
 assert.equal(peer.api,null);
 assert.equal(peer.armed,false);
 assert.equal(feed.disconnectCount,0);
 assert.equal(p.engines.get('XAUUSDT'),engine);
 assert.equal(p.marketStatus('XAUUSDT').ready,true);
 await p.startFeeds();
 assert.equal(feed.connectCount,1,'Reconnecting credentials does not create a duplicate public feed');
 assert.equal(peer.armed,false);
 assert.equal(entries.length,0);
});

test('Removing an exchange-verified flat peer also disconnects its market stream',async t=>{
 const {p,prime,created}=await fixture(t);
 await p.startFeeds();prime();
 const peer=p.get('XAUUSDT'),old=created.get('XAUUSDT');
 peer.api={close(){}};
 peer.inspect=async()=>({positionBTC:0,openOrders:0,openAlgos:0});
 await p.remove('XAUUSDT');
 assert.equal(p.get('XAUUSDT'),null);
 assert.equal(old.disconnectCount,1);
 assert.equal(p.feeds.has('XAUUSDT'),false);
 assert.equal(p.engines.has('XAUUSDT'),false);
 assert.equal(p.marketQuotes.has('XAUUSDT'),false);
});


test('Dashboard pushes the chosen feed immediately, expires silent prices, and never fetches a ticker',async t=>{
 const stream=new MarketQuoteStream(symbol=>p.marketSnapshot(symbol));
 const {p,prime,advance,getNow}=await fixture(t,{onMarketQuote:symbol=>stream.publish(symbol)});
 await p.startFeeds();
 p.publicGet=()=>{throw Error('Unexpected exchange REST lookup');};
 t.mock.timers.enable({apis:['setInterval']});
 const response=()=>{
  const res=new EventEmitter();
  res.frames=[];
  res.writeHead=(status,headers)=>{
   assert.equal(status,200);assert.match(headers['Content-Type'],/text\/event-stream/);
  };
  res.write=data=>{if(data.startsWith('data: '))res.frames.push(JSON.parse(data.slice(6)));return !res.full;};
  res.end=()=>res.emit('close');
  return res;
 };
 const xau=response(),btc=response();
 stream.subscribe('XAUUSDT',xau);
 stream.subscribe('BTCUSDT',btc);
 assert.equal(xau.frames[0].price,null);
 assert.equal(btc.frames[0].at,null);
 const feed=prime();
 assert.equal(xau.frames.at(-1).price,100);
 assert.equal(xau.frames.at(-1).at,getNow());
 assert.equal(btc.frames.length,1);
 advance(3000);
 const mark={symbol:'XAUUSDT',price:101,time:getNow(),receivedAt:getNow()};
 feed.callbacks.onMark(mark);
 assert.deepEqual(xau.frames.at(-1),p.marketSnapshot('XAUUSDT'));
 assert.equal(xau.frames.at(-1).markPrice,101);
 assert.equal(xau.frames.at(-1).markReceivedAt,getNow());
 advance(2001);t.mock.timers.tick(1000);
 assert.equal(xau.frames.at(-1).lastPrice,null);
 assert.equal(xau.frames.at(-1).markPrice,101);
 advance(3000);t.mock.timers.tick(1000);
 assert.equal(xau.frames.at(-1).markPrice,null);

 // A stalled local client skips intermediate trade ticks and catches up on drain.
 xau.full=true;
 const trade=price=>feed.callbacks.onTrade({symbol:'XAUUSDT',price,time:getNow(),receivedAt:getNow()});
 trade(111);trade(112);trade(113);
 assert.equal(xau.frames.at(-1).lastPrice,111);
 xau.full=false;xau.emit('drain');
 assert.equal(xau.frames.at(-1).lastPrice,113);
 feed.live=false;feed.state='stale';feed.callbacks.onStatus({state:'stale',message:'loss'});
 assert.equal(xau.frames.at(-1).state,'stale');
 assert.equal(xau.frames.at(-1).lastPrice,null);
 const btcSource=new BtcMarketQuote({clock:getNow});
 const btcFeed={state:'live',healthy:()=>true,disconnect(){}};
 p.attachMarket('BTCUSDT',{feed:btcFeed,quote:btcSource,engine:{}});
 btcSource.updateTrade({price:70000,time:getNow(),receivedAt:getNow()});
 stream.publish('BTCUSDT');
 assert.equal(btc.frames.at(-1).lastPrice,70000);
 assert.equal(xau.frames.at(-1).lastPrice,null);
 xau.emit('close');
 assert.equal(stream.groups.has('XAUUSDT'),false);
 p.stopFeeds();stream.close();
 assert.equal(btc.frames.at(-1).state,'disconnected');
 assert.equal(btc.frames.at(-1).lastPrice,null);
 assert.equal(stream.groups.size,0);
 assert.equal(stream.timer,null);
});
