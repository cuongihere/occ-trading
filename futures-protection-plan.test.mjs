import test from 'node:test';
import assert from 'node:assert/strict';
import {protectionRequests} from './futures-protection-plan.mjs';
test('STOP close-all excludes quantity/reduceOnly, then three TP market orders reserve exact BTC legs',()=>{
 const a=protectionRequests({side:'LONG',entryPrice:77000,filledQty:.032,stepSize:.001,
 tickSize:.1,clientPrefix:'OCCBTC-test001'},{slPercent:1,tp1Qty:33,tp2Qty:33});
 assert.equal(a.stop.closePosition,'true');
 assert.equal(a.stop.type,'STOP_MARKET');
 assert.equal(a.stop.quantity,undefined);
 assert.equal(a.stop.reduceOnly,undefined);
 assert.equal(a.tps.length,3);
 assert.ok(a.tps.every(x=>x.reduceOnly==='true'&&x.type==='TAKE_PROFIT_MARKET'));
 assert.deepEqual(a.qtys,[.01,.01,.012]);
 assert.ok(Number(a.stop.triggerPrice)<77000);
 assert.ok(a.tps.every(x=>Number(x.triggerPrice)>77000));
});
test('rejects tiny real BTC fill that cannot support three TP steps',()=>{
 assert.throws(()=>protectionRequests({side:'SHORT',entryPrice:77000,filledQty:.001,
 stepSize:.001,tickSize:.1,clientPrefix:'OCCBTC-tiny'},{tp1Qty:33,tp2Qty:33}),/step size/);
});
test('SHORT stop above entry and targets below entry',()=>{
 const a=protectionRequests({side:'SHORT',entryPrice:77000,filledQty:.032,stepSize:.001,
 tickSize:.1,clientPrefix:'OCCBTC-test002'},{slPercent:1,tp1Val:1,tp2Val:2,tp3Val:3});
 assert.equal(a.stop.side,'BUY');
 assert.ok(Number(a.stop.triggerPrice)>77000);
 assert.ok(a.tps.every(x=>Number(x.triggerPrice)<77000));
});

test('browser-generated OCCBTC 7-byte hex ID can register STOP and three TP IDs',()=>{
 const prefix='OCCBTC-1234567890abcd';
 const q=protectionRequests({side:'LONG',entryPrice:77000,filledQty:0.032,stepSize:0.001,tickSize:0.1,clientPrefix:prefix},{});
 assert.equal(q.stop.clientAlgoId,prefix+'-SL');
 assert.deepEqual(q.tps.map(x=>x.clientAlgoId),[prefix+'-TP1',prefix+'-TP2',prefix+'-TP3']);
});

test('TP3 owns every remaining lot when binary subtraction is just below an integer step',()=>{
 const fill=1100.6798,step=.0001;
 const plan=protectionRequests({side:'LONG',entryPrice:1,filledQty:fill,stepSize:step,
  tickSize:.01,clientPrefix:'OCCM-round'},{tp1Qty:33,tp2Qty:33});
 assert.deepEqual(plan.qtys,[363.2243,363.2243,374.2312]);
 assert.equal(plan.qtys.reduce((sum,q)=>sum+Math.round(q/step),0),Math.round(fill/step));
 assert.throws(()=>protectionRequests({side:'SHORT',entryPrice:1,filledQty:.0125,stepSize:.001,
  tickSize:.01,clientPrefix:'OCCM-odd'},{}),/exactly/);
});
