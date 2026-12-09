import {M15} from './occ-signal-engine.mjs';

const barAt=time=>Math.floor(time/M15)*M15;

// The signed trading callbacks never consume data from this observer. Only
// validated, live public trades and the canonical signal enter the comparison.
export class EntryComparisonMarket {
 constructor(symbol,registry,getEngine){
  this.symbol=symbol;this.registry=registry;this.getEngine=getEngine;
  this.active=false;this.waiting=null;this.lastId=null;this.opening=null;this.basis=null;
  try{this.observer=registry?.forSymbol(symbol);}
  catch(error){this.report(error);}
 }
 report(error){console.error('OCC entry comparison',this.symbol,error?.message??String(error));}
 notify(event,...args){
  if(!this.observer)return;
  try{this[event](...args);}
  catch(error){
   this.report(error);
   // A broken observer must never disconnect the feed or block an order.
   try{this.observer.interrupt();}catch{}
   this.observer=null;this.waiting=null;
  }
 }
 status(live,now){
  if(!live){
   if(this.active)this.observer.interrupt();
   this.active=false;this.waiting=null;this.lastId=null;this.opening=null;this.basis=null;
  }else if(!this.active&&Number.isSafeInteger(now)){
   this.observer.resume(now);this.active=true;
  }
 }
 gap(now){
  this.observer.interrupt();this.observer.resume(now);this.waiting=null;
 }
 open(opening,now){
  if(this.opening?.time===opening.time)return;
  this.opening=opening;this.flush(now);
 }
 findBasis(time){
  if(this.basis?.barTime!==time)this.basis=this.getEngine()?.comparisonBasis(time,this.opening);
  return this.basis;
 }
 trade(t){
  if(!this.active||t.symbol!==this.symbol||!Number.isFinite(t.price)||t.price<=0||
     !Number.isSafeInteger(t.id)||!Number.isSafeInteger(t.time))return;
  if(this.lastId!==null){
   if(t.id<=this.lastId)return;
   if(t.id!==this.lastId+1)this.gap(t.time+1);
  }
  this.lastId=t.id;
  const time=barAt(t.time),engine=this.getEngine();
  if(!engine?.ready||time<=engine.lastCandleTime)return;
  const basis=this.findBasis(time);
  if(basis){this.observer.trade(t,basis);return;}
  // The first trade of a new M15 may arrive before the previous closed kline
  // or the new H4 opening price. Keep the short WebSocket reordering window.
  if(this.waiting&&this.waiting.time!==time)this.gap(t.time);
  if(!this.waiting)this.waiting={time,low:t.price,high:t.price};
  else{
   this.waiting.low=Math.min(this.waiting.low,t.price);
   this.waiting.high=Math.max(this.waiting.high,t.price);
  }
 }
 flush(now){
  if(!this.active||!this.waiting)return;
  const {time,low,high}=this.waiting,basis=this.findBasis(time);
  if(!basis)return;
  this.waiting=null;
  // A cross from before the reference was known was not actionable. Never
  // backdate its price/time or treat this candle as a fully observed sample.
  if((basis.previous<=0&&high>basis.triggerPrice)||(basis.previous>=0&&low<basis.triggerPrice))
   this.gap(Math.max(now,time+1));
 }
 close(bar,signal,live,now){
  if(!this.active||!live){
   this.observer.skip(bar.time);
   if(this.active)this.gap(now);
   return;
  }
  if(this.waiting&&this.waiting.time<=bar.time){
   this.gap(now);
  }
  this.observer.close(bar,signal);
  this.flush(now);
 }
 release(){
  this.notify('status',false);
  try{this.registry?.release?.(this.symbol);}catch(error){this.report(error);}
  this.observer=null;
 }
}
