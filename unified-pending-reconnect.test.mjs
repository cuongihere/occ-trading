import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {BrowserFutures} from './futures-browser-service.mjs';
import {UnifiedPortfolio} from './unified-portfolio.mjs';

const symbol='XAUUSDT';
const credentials={apiKey:'unit-original-api-key',apiSecret:'unit-original-api-secret'};
const pending=()=>({phase:'LIMIT_PENDING',symbol,clientId:'OCCM-0123456789abcd',
 orderId:'731',side:'LONG',qty:0.273,price:3654.72,
 startedAt:1700000000000,expiresAt:1700000030000,goodTillDate:1700000660000,
 stepSize:0.001,tickSize:0.01});

function fixture(t,{phase='LIMIT_PENDING',saved=credentials,source=credentials,
 orderPatch={},pendingPatch={},protection=null,readOrder=null}={}){
 const dir=mkdtempSync(join(tmpdir(),'occ-pending-reconnect-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const checkpoint={...pending(),phase,...pendingPatch};
 writeFileSync(join(dir,'unified-symbols.json'),JSON.stringify({symbols:[{symbol,selected:true}]}));
 writeFileSync(join(dir,'futures-XAUUSDT-intent.json'),JSON.stringify(checkpoint));
 if(protection)writeFileSync(join(dir,'futures-XAUUSDT-protection.json'),JSON.stringify(protection));
 const vaultCalls={save:0,delete:0,load:0};
 const vault={exists:()=>saved!==null,load:()=>{vaultCalls.load++;return saved?{...saved}:null;},
  save:()=>{vaultCalls.save++;},delete:()=>{vaultCalls.delete++;}};
 const btc=new BrowserFutures({dataDir:dir,credentialVault:vault});
 btc.api={key:source.apiKey,secret:source.apiSecret,close(){throw Error('Must not close canonical BTC API');}};
 btc.environment='production';
 const portfolio=new UnifiedPortfolio({dataDir:dir,btc,
  publicGet:async()=>{throw Error('No public network reads expected');}});
 const peer=portfolio.get(symbol),calls=[];
 const order={symbol,orderId:731,clientOrderId:checkpoint.clientId,positionSide:'BOTH',
  type:'LIMIT',timeInForce:'GTD',side:'BUY',status:'FILLED',price:'3654.72',
  origQty:'0.273',executedQty:'0.273',avgPrice:'3654.72',cumQuote:'997.73856',
  reduceOnly:false,...orderPatch};
 let connections=0,closed=0;
 const api={key:source.apiKey,secret:source.apiSecret,
  async syncClock(){calls.push({method:'CLOCK'});},
  close(){closed++;},
  async get(path,params={}){
   calls.push({method:'GET',path,params});
   if(path==='/fapi/v2/account')return {canTrade:true,
    assets:[{asset:'USDT',availableBalance:'1000',walletBalance:'1000'}],
    positions:[{symbol,positionAmt:'0.273'}]};
   if(path==='/fapi/v1/positionSide/dual')return {dualSidePosition:false};
   if(path==='/fapi/v1/symbolConfig')return [{symbol,marginType:'ISOLATED',leverage:5}];
   if(path==='/fapi/v3/positionRisk')return [{symbol,positionSide:'BOTH',
    positionAmt:'0.273',entryPrice:'3654.72',markPrice:'3654.72',unRealizedProfit:'0'}];
   if(path==='/fapi/v1/openOrders'||path==='/fapi/v1/openAlgoOrders')return [];
   if(path==='/fapi/v1/exchangeInfo')return {symbols:[{
    symbol,contractType:'TRADIFI_PERPETUAL',status:'TRADING',quoteAsset:'USDT',marginAsset:'USDT',
    filters:[{filterType:'LOT_SIZE',stepSize:'0.001',minQty:'0.001',maxQty:'1000'},
     {filterType:'MARKET_LOT_SIZE',stepSize:'0.001',minQty:'0.001',maxQty:'1000'},
     {filterType:'PRICE_FILTER',tickSize:'0.01'},
     {filterType:'MIN_NOTIONAL',notional:'5'}]
   }]};
   if(path==='/fapi/v1/order')return readOrder?await readOrder(order):{...order};
   throw Error('Unexpected signed read '+path);
  },
  async post(path,params){calls.push({method:'POST',path,params});throw Error('Reconnect must not mutate Binance');},
  async del(path,params){calls.push({method:'DELETE',path,params});throw Error('Reconnect must not mutate Binance');}
 };
 peer.transportFactory=params=>{
  connections++;
  assert.deepEqual(params.allowedSymbols,[symbol]);
  assert.equal(params.unifiedConsent,'OCC_UNIFIED_SYMBOL_EXECUTOR');
  assert.equal(params.apiKey,source.apiKey);
  return api;
 };
 return {dir,portfolio,btc,peer,checkpoint,calls,order,api,vaultCalls,
  connections:()=>connections,closed:()=>closed};
}

test('Restarted XAU LIMIT reconnects with saved credentials and exact signed ownership, without trading or arming',async t=>{
 const h=fixture(t);
 assert.equal(h.peer.armed,false);assert.equal(h.peer.halted,true);
 assert.equal(h.peer.api,null);assert.equal(h.peer.vault.exists(),true);
 await h.portfolio.connectPeers();
 assert.equal(h.peer.api,h.api);
 assert.equal(h.peer.pendingLimit.orderId,h.checkpoint.orderId);
 assert.equal(h.peer.armed,false);assert.equal(h.peer.halted,true);
 assert.equal(h.peer.busy,false);
 const lookup=h.calls.filter(c=>c.path==='/fapi/v1/order');
 assert.equal(lookup.length,1);
 assert.equal(lookup[0].params.symbol,symbol);
 assert.equal(String(lookup[0].params.orderId),h.checkpoint.orderId);
 assert.equal(h.calls.filter(c=>['POST','DELETE'].includes(c.method)).length,0);
 assert.equal(h.vaultCalls.save,0);assert.equal(h.vaultCalls.delete,0);
 assert.equal(h.btc.api.key,credentials.apiKey);
});

test('Uncertain LIMIT cancel survives restart binding without a second cancellation',async t=>{
 const h=fixture(t,{phase:'LIMIT_CANCEL_SENDING'});
 await h.portfolio.connectPeers();
 assert.equal(h.peer.limitCancelUncertain,true);
 assert.equal(h.peer.pendingLimit.phase,'LIMIT_CANCEL_SENDING');
 assert.equal(h.calls.some(c=>['POST','DELETE'].includes(c.method)),false);
 const persisted=JSON.parse(readFileSync(h.peer.intentPath,'utf8'));
 assert.equal(persisted.phase,'LIMIT_CANCEL_SENDING');
});

test('Shared peer credential adapter can never overwrite or delete the canonical encrypted API',t=>{
 const h=fixture(t);
 assert.deepEqual(h.peer.vault.load(),credentials);
 h.peer.vault.save({apiKey:'different-key',apiSecret:'different-secret'});
 h.peer.vault.delete();
 assert.equal(h.vaultCalls.save,0);assert.equal(h.vaultCalls.delete,0);
 assert.deepEqual(h.btc.vault.load(),credentials);
});

for(const [name,options] of [
 ['missing encrypted credentials',{saved:null}],
 ['different canonical API',{source:{apiKey:'unit-replacement-api-key',apiSecret:'unit-replacement-api-secret'}}]
])test('Pending XAU reconnect rejects '+name+' before any signed call',async t=>{
 const h=fixture(t,options);
 await assert.rejects(()=>h.portfolio.connectPeers(),/API|LIMIT|tài khoản/);
 assert.equal(h.connections(),0);assert.equal(h.calls.length,0);
 assert.equal(h.peer.api,null);assert.equal(h.peer.pendingLimit.orderId,'731');
 assert.equal(h.peer.armed,false);
});

for(const [name,orderPatch] of [
 ['wrong symbol',{symbol:'BTCUSDT'}],['wrong client id',{clientOrderId:'OCCM-fedcba98765432'}],
 ['wrong order id',{orderId:732}],['wrong direction',{side:'SELL'}],
 ['wrong quantity',{origQty:'0.274'}],['wrong price',{price:'3654.73'}],
 ['wrong position mode',{positionSide:'LONG'}]
])test('Legacy pending XAU reconnect rejects signed readback with '+name,async t=>{
 const h=fixture(t,{orderPatch});
 await assert.rejects(()=>h.portfolio.connectPeers(),/LIMIT|order|Order|không|xác minh/);
 assert.equal(h.peer.api,null);assert.equal(h.closed(),1);
 assert.equal(h.peer.pendingLimit.orderId,'731');
 assert.equal(h.peer.armed,false);assert.equal(h.peer.halted,true);
 assert.equal(h.calls.some(c=>['POST','DELETE'].includes(c.method)),false);
});

test('Connected pending XAU cannot switch accounts when the canonical BTC connection changes',async t=>{
 const h=fixture(t);
 await h.portfolio.connectPeers();
 h.btc.api={key:'another-unit-api-key',secret:'another-unit-api-secret'};
 await assert.rejects(()=>h.portfolio.connectPeers(),/chưa thể đổi/);
 assert.equal(h.peer.api,h.api);assert.equal(h.closed(),0);assert.equal(h.connections(),1);
});

test('New LIMIT credential fingerprint permits only its original saved API key',async t=>{
 const fingerprint=createHash('sha256').update(credentials.apiKey).digest('hex');
 const h=fixture(t,{pendingPatch:{accountKeyFingerprint:fingerprint}});
 await h.portfolio.connectPeers();
 assert.equal(h.peer.api,h.api);assert.equal(h.peer.armed,false);
 assert.equal(h.peer.pendingLimit.accountKeyFingerprint,fingerprint);
});

for(const fingerprint of [null,'invalid-fingerprint',createHash('sha256').update('old-unit-api-key').digest('hex')])
 test('New LIMIT rejects an invalid or different persisted credential fingerprint before signed calls: '+String(fingerprint).slice(0,12),async t=>{
  const h=fixture(t,{pendingPatch:{accountKeyFingerprint:fingerprint}});
  await assert.rejects(()=>h.portfolio.connectPeers(),/API|LIMIT|tài khoản|khóa/);
  assert.equal(h.connections(),0);assert.equal(h.calls.length,0);
  assert.equal(h.peer.api,null);assert.equal(h.peer.armed,false);
 });

test('Pending reconnect excludes background poll and explicit reconciliation while signed ownership is unresolved',async t=>{
 let release,started;
 const entered=new Promise(resolve=>{started=resolve;});
 const gate=new Promise(resolve=>{release=resolve;});
 const h=fixture(t,{readOrder:async order=>{started();await gate;return {...order};}});
 const connection=h.portfolio.connectPeers();
 await entered;
 try{
  assert.equal(h.peer.connecting,true);
  await assert.rejects(()=>h.portfolio.connectPeers(),/xác minh kết nối/);
  await h.peer.pollLimit();
  await assert.rejects(()=>h.peer.checkBinanceAndReconcile(),/kết nối|xác minh|đang|Đang|API/);
  assert.equal(h.calls.filter(c=>c.path==='/fapi/v1/order').length,1,
   'Only the connection binding owns the pending order read during reconnect');
  assert.equal(h.calls.some(c=>['POST','DELETE'].includes(c.method)),false);
 }finally{release();await connection;}
 assert.equal(h.peer.connecting,false);assert.equal(h.peer.armed,false);
});

test('Direct per-symbol restore also verifies pending ownership before exposing a recovered connection',async t=>{
 const h=fixture(t,{orderPatch:{clientOrderId:'OCCM-fedcba98765432'}});
 await h.peer.restoreSavedConnection();
 assert.equal(h.peer.api,null);
 assert.equal(h.peer.armed,false);assert.equal(h.peer.halted,true);
 assert.equal(h.calls.filter(c=>c.path==='/fapi/v1/order').length,1);
 assert.equal(h.calls.some(c=>['POST','DELETE'].includes(c.method)),false);
});

test('Reconnect preserves an uncertain protective POST checkpoint and sends no replacement STOP',async t=>{
 const protection={phase:'HALTED',halted:true,entry:{symbol,orderId:'731',side:'LONG',
  qty:0.273,entryPrice:3654.72,clientPrefix:'OCCM-0123456789abcd'},stop:null,tps:[],
  inFlight:{role:'SL',clientAlgoId:'OCCM-0123456789abcd-SL',at:1700000030001}};
 const h=fixture(t,{protection});
 await h.portfolio.connectPeers();
 assert.deepEqual(h.peer.previousProtection,protection);
 assert.deepEqual(JSON.parse(readFileSync(h.peer.protectionPath,'utf8')),protection);
 assert.equal(h.peer.halted,true);assert.equal(h.peer.armed,false);
 assert.equal(h.calls.some(c=>['POST','DELETE'].includes(c.method)),false);
});
