import test from 'node:test';
import assert from 'node:assert/strict';
import {TelegramMarket} from './telegram-market.mjs';
import {TelegramOCC} from './telegram.mjs';
import {M15,H4} from './occ-signal-engine.mjs';
function fixture(){
 let now=H4*400+3000;
 const log=[],vault={exists:()=>!!vault.saved,save:v=>vault.saved=v,load:()=>vault.saved,delete:()=>vault.saved=null};
 const app=new TelegramOCC({vault,clock:()=>now,send:async(token,method,p)=>{
  log.push({method,p});
  if(method==='getMe')return {is_bot:true,username:'mock_bot'};
  if(method==='sendMessage')return {message_id:log.length};
  if(method==='getUpdates')return [];
 }});
 const start={action:'start',token:'123456789:'+'T'.repeat(32),remember:true};
 const pair=async()=>{
  const r=await app.control(start);
  const msg={chat:{type:'private',id:123456},from:{id:123456},text:'/start '+r.code};
  await app.update({message:{...msg,chat:{type:'group',id:123456}}});
  assert.equal(app.chat,null);
  await app.update({message:msg});
  assert.equal(app.chat,'123456');
 };
 return {app,log,pair,start,vault,now:()=>now,advance:ms=>now+=ms};
}
test('Only private owner and original Telegram alert can select a coin, once',async()=>{
 const {app,log,pair,start,now}=fixture();await pair();
 assert.ok(!JSON.stringify(app.status()).includes(start.token));
 const signal=Object.freeze({symbol:'NEARUSDT',time:now(),side:'LONG',candleClose:2.3});
 app.enqueue(signal);await app.flush();
 const data=log.at(-1).p.reply_markup.inline_keyboard[0][0].callback_data;
 const cb={id:'a',data,from:{id:123456},message:{chat:{type:'private',id:123456},message_id:log.length}};
 for(const bad of [{from:{id:33}},{message:{...cb.message,message_id:1}},{data:'pick:NEARUSDT'}]){
  await app.update({callback_query:{...cb,...bad}});assert.equal(app.selection,null);
 }
 await app.update({callback_query:cb});assert.equal(app.selection.symbol,'NEARUSDT');
 app.selection=null;await app.update({callback_query:cb});assert.equal(app.selection,null);
});
test('Expiry, stop, vault restore and deletion',async()=>{
 const {app,log,pair,now,advance,vault}=fixture();await pair();
 app.enqueue({symbol:'TAOUSDT',side:'SHORT',time:now(),candleClose:300});await app.flush();
 const data=log.at(-1).p.reply_markup.inline_keyboard[0][0].callback_data;
 advance(120000);
 await app.update({callback_query:{data,from:{id:123456},message:{chat:{type:'private',id:123456},message_id:log.length}}});
 assert.equal(app.selection,null);
 await app.control({action:'stop'});assert.equal(app.token,null);
 await app.control({action:'start',remember:false});assert.equal(app.chat,'123456');
 await app.control({action:'forget'});assert.equal(vault.exists(),false);assert.equal(app.market,null);
});
test('Scanner: no warmup signal, live M15 once per contract, no Square daily limit',async()=>{
 let now=400*H4+4000;const out=[];
 const info={symbols:Array.from({length:25},(_,i)=>({symbol:'X'+i+'USDT',status:i===24?'BREAK':'TRADING',contractType:'PERPETUAL',quoteAsset:'USDT',marginAsset:'USDT'}))};
 const scan=new TelegramMarket({clock:()=>now,emit:s=>out.push(s),get:async(path,q)=>{
  if(path==='exchangeInfo')return info;
  const dt=q.interval==='4h'?H4:M15,end=q.endTime+1;
  return Array.from({length:q.limit},(_,i)=>{
   const t=end+(i-q.limit)*dt;
   return [t,100,102,99,t===400*H4&&dt===M15?101:100,1,t+dt-1];
  });
 }});
 await scan.tick();assert.equal(out.length,0);assert.equal(scan.stats.ready,24);
 now+=M15;await Promise.all([scan.tick(),scan.tick()]);await scan.tick();
 assert.equal(out.length,24);assert.equal(out[0].side,'LONG');assert.equal(new Set(out.map(x=>x.symbol)).size,24);
 scan.stop();now+=M15;await scan.tick();assert.equal(out.length,24);
});
test('Each Telegram chart links to its own Binance perpetual M15 without selecting a symbol',async()=>{
 const {app,pair,log,now}=fixture();await pair();
 const symbols=['NEARUSDT','1000PEPEUSDT','BTCUSDT'];
 for(const symbol of symbols)app.enqueue({symbol,side:'LONG',time:now(),candleClose:2});
 await app.flush();
 const rows=log.at(-1).p.reply_markup.inline_keyboard;
 assert.equal(rows.length,3);
 for(const [i,[pick,chart]] of rows.entries()){
  assert.match(pick.callback_data,/^pick:/);
  assert.equal(chart.url,'https://www.tradingview.com/chart/?symbol=BINANCE%3A'+symbols[i]+'.P&interval=15');
  assert.equal(chart.callback_data,undefined);
 }
 await app.control({action:'test'});
 assert.deepEqual(log.at(-1).p.reply_markup.inline_keyboard,[[rows[0][1]]]);
 assert.equal(app.selection,null);
});

test('One tap submits immediately once, bound to fresh owner alert and session',async()=>{
 const {app,pair,log,now,advance}=fixture(),account={};
 let trades=0;
 app.trader={account:()=>account,preview:signal=>({signal,text:'preview'}),
  execute:async(t,current)=>{current();trades++;return 'ok';}};
 await pair();
 const grant={action:'trade-on',chat:'123456',confirm:true,oneTap:true};
 await assert.rejects(app.control({...grant,oneTap:false}));
 await assert.rejects(app.control({...grant,chat:'999'}));
 await app.control(grant);
 const tap=(data,message_id,id=123456)=>app.update({callback_query:{data,from:{id},message:{message_id,chat:{type:'private',id:123456}}}});
 const offer=async symbol=>{
  app.enqueue({symbol,time:now(),side:'SHORT',candleClose:100});
  await app.flush();
  assert.match(log.at(-1).p.reply_markup.inline_keyboard[0][0].text,/Vào SHORT/);
  return [log.at(-1).p.reply_markup.inline_keyboard[0][0].callback_data,log.length];
 };
 const [data,m]=await offer('ETHUSDT');
 await tap(data,m,42);await tap(data,m-1);
 assert.equal(trades,0);
 await Promise.all([tap(data,m),tap(data,m)]);
 assert.equal(trades,1);
 advance(2000);
 const changed=await offer('BTCUSDT');
 await tap(changed[0].replace('enter:','pick:'),changed[1]);
 await app.control({action:'trade-off'});await app.control(grant);await tap(...changed);
 advance(2000);
 const old=await offer('NEARUSDT');
 advance(120000);await tap(...old);
 const revoked=await offer('DOTUSDT');
 await app.control({action:'trade-off'});await tap(...revoked);
 assert.equal(trades,1);
 await app.control(grant);await app.control({action:'stop'});
 assert.equal(app.status().trading,false);
});

test('/auto private management is independent of trading, bound to owner, message, consent and expiry',async()=>{
 const {app,pair,log,advance}=fixture(),account={},actions=[];
 app.trader={account:()=>account,autoRows:()=>[{symbol:'BTCUSDT',state:'ON',s:{}},{symbol:'ETHUSDT',state:'ON',s:{}}],
  manage:async(row,remove,current)=>{current();actions.push([row.symbol,remove]);return 'done';}};
 await pair();
 const message={chat:{type:'private',id:123456},from:{id:123456},text:'/auto'};
 const menu=async()=>{await app.update({message});return log.at(-1).p.reply_markup?.inline_keyboard;};
 assert.equal(await menu(),undefined);
 const grant={action:'manage-on',chat:'123456',confirm:true};
 await assert.rejects(app.control({...grant,confirm:false}));
 await app.control(grant);
 assert.equal(app.status().trading,false);
 const tap=(data,message_id,id=123456)=>app.update({callback_query:{id:'cb',data,from:{id},message:{message_id,chat:message.chat}}});
 const choose=async()=>{
  const rows=await menu();
  assert.equal(rows[0].length,1);
  const data=rows[1][1].callback_data,n=log.length;
  await tap(data,n,123);await tap(data,n-1);await tap(data,n);
  return [log.at(-1).p.reply_markup.inline_keyboard[0][0].callback_data,log.length];
 };
 const first=await choose();
 assert.equal(actions.length,0);
 await tap(first[0].replace('apply:','dismiss:'),first[1]);await tap(...first);
 const expired=await choose();advance(120000);await tap(...expired);
 const revoked=await choose();await app.control({action:'manage-off'});await tap(...revoked);
 assert.equal(actions.length,0);
 await app.control(grant);
 const valid=await choose();
 await Promise.all([tap(...valid),tap(...valid)]);
 assert.deepEqual(actions,[['ETHUSDT',true]]);
 await app.control({action:'stop'});assert.equal(app.status().managing,false);
});
