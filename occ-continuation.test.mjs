import test from 'node:test';
import assert from 'node:assert/strict';
import {OCCContinuation} from './occ-continuation.mjs';
import {validateLiveConfig} from './futures-sizing.mjs';
function fixture(side='SHORT'){
 const d=new OCCContinuation();let time=0;
 const band=side==='SHORT'?{openSeries:102,closeSeries:100}:{openSeries:100,closeSeries:102};
 const emit=(bar,opts={})=>{time+=900000;return d.observe({time,closeTime:time+899999,...bar},
  {previous:band,current:{time,...band},live:true,eligible:true,symbol:'DOTUSDT',observedAt:time+900010,...opts});};
 const away=side==='SHORT'?{open:98,high:99,low:96,close:97}:{open:104,high:106,low:103,close:105};
 const rejection=side==='SHORT'?{open:99,high:102,low:97,close:98}:{open:103,high:105,low:100,close:104};
 return {d,emit,away,rejection};
}
for(const side of ['SHORT','LONG'])test(`${side} continuation requires a detached candle and a closed rejection; one entry per retest`,()=>{
 const {emit,away,rejection}=fixture(side);
 assert.equal(emit(rejection),null);
 assert.equal(emit(away),null);
 const s=emit(rejection);assert.equal(s.side,side);assert.equal(s.kind,'CONTINUATION');
 assert.equal(emit(rejection),null);assert.equal(emit(rejection),null);
 emit(away);assert.ok(emit(rejection));
});
test('warmup, crossed trend, broken sequence, malformed OHLC and a candle closing through the band never add',()=>{
 const {d,emit,away,rejection}=fixture();
 emit(away);assert.equal(emit(rejection,{live:false}),null);assert.equal(emit(rejection),null);
 emit(away);assert.equal(emit(rejection,{cross:'LONG'}),null);
 emit(away);d.lastTime-=900000;assert.equal(emit(rejection),null);
 emit(away);assert.equal(emit({...rejection,high:NaN}),null);
 emit(away);assert.equal(emit({...rejection,close:101}),null);
 emit(away);assert.equal(emit({...rejection,high:100,open:99.9,close:99.8}),null);
});
test('continuation defaults off, accepts decimal comma margin and rejects invalid limits',()=>{
 assert.equal(validateLiveConfig({}).continuationEnabled,false);
 assert.equal(validateLiveConfig({continuationMarginUSDT:'20,5'}).continuationMarginUSDT,20.5);
 for(const config of [{continuationEnabled:'true'},{continuationMarginUSDT:''},{continuationMarginUSDT:0},
  {continuationMarginUSDT:1001},{continuationMaxAdds:0},{continuationMaxAdds:11},{continuationMaxAdds:1.5}])
  assert.throws(()=>validateLiveConfig(config));
});
