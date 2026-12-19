import test from 'node:test';
import assert from 'node:assert/strict';
import {steppedTrade} from './test-support/step-stop-exchange.mjs';
import {advanceStepStop} from './futures-step-stop.mjs';
import {validateLiveConfig,bufferedEntryStop,roundTick} from './futures-sizing.mjs';
test('buffer accepts Vietnamese decimals and rejects invalid inputs',()=>{
 assert.equal(validateLiveConfig({stepStopBufferPct:'0,5'}).stepStopBufferPct,.5);
 assert.equal(bufferedEntryStop(100,'LONG',.5),99.5);
 assert.equal(bufferedEntryStop(100,'SHORT',.5),100.49999999999999);
 for(const v of ['',-1,100,'abc','0,5,2',Infinity])assert.throws(()=>validateLiveConfig({stepStopBufferPct:v}));
});
for(const side of ['LONG','SHORT'])test(side+' buffers TP1 stop and preserves TP2 target',async t=>{
 const fx=await steppedTrade(t,{side}),{s}=fx;
 s.config.stepStopBufferPct=.5;
 const entry=s.activeProtection.entry.entryPrice,tp1=Number(fx.findLeg('TP1').triggerPrice);
 fx.fillLeg('TP1');
 assert.equal(await advanceStepStop(s),true);
 assert.equal(s.activeProtection.stop.triggerPrice,roundTick(bufferedEntryStop(entry,side,.5),s.filters.tickSize,side==='LONG'?'down':'up'));
 fx.fillLeg('TP2');
 assert.equal(await advanceStepStop(s),true);
 assert.equal(s.activeProtection.stop.triggerPrice,tp1);
});
test('large buffer never loosens existing stop',async t=>{
 const fx=await steppedTrade(t),{s}=fx;
 s.config.stepStopBufferPct=50;
 const old=s.activeProtection.stop.id;
 fx.fillLeg('TP1');
 assert.equal(await advanceStepStop(s),false);
 assert.equal(s.activeProtection.stop.id,old);
});
