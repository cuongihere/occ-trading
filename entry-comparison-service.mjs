import {Worker} from 'node:worker_threads';
import {resolve} from 'node:path';
import {EntryComparison} from './entry-comparison.mjs';

export class EntryComparisons {
 constructor(dataDir) {
  this.observers = new Map();
  this.requests = new Map();
  this.nextId = 1;
  this.failure = null;
  try {
   this.worker = new Worker(new URL('./entry-comparison-store.mjs',import.meta.url),{
    execArgv:[],workerData:{path:resolve(dataDir,'entry-comparison.sqlite')}
   });
   this.worker.on('message',({id,result,error})=>{
    const request = this.requests.get(id);
    if (!request) return;
    this.requests.delete(id);
    if (error) request.reject(new Error(error));
    else request.resolve(result);
   });
   this.worker.on('error',error=>this.fail(error));
   this.finished = new Promise(resolve=>{
    this.worker.once('exit',code=>{
     if (!this.closing) this.fail(new Error('Bộ ghi so sánh đã dừng ('+code+').'));
     resolve();
    });
   });
   this.worker.postMessage({op:'open'});
  } catch (error) { this.fail(error); }
 }
 fail(error) {
  this.failure = error;
  for (const request of this.requests.values()) request.reject(error);
  this.requests.clear();
  console.error('OCC entry comparison:',error.message);
 }
 forSymbol(symbol) {
  if (!this.observers.has(symbol)) {
   this.observers.set(symbol,new EntryComparison({symbol,onRow:row=>{
    if (!this.closing && !this.failure) this.worker.postMessage({op:'write',row});
   }}));
  }
  return this.observers.get(symbol);
 }
 release(symbol) {
  const observer = this.observers.get(symbol);
  if (observer) {
   observer.interrupt();
   this.observers.delete(symbol);
  }
 }
 async read(query) {
  if (this.failure) throw this.failure;
  if (this.closing) throw Error('Bộ ghi so sánh đang dừng.');
  const id = this.nextId++;
  return new Promise((resolve,reject)=>{
   this.requests.set(id,{resolve,reject});
   try { this.worker.postMessage({op:'read',id,query}); }
   catch (error) { this.requests.delete(id); reject(error); }
  });
 }
 async close() {
  if (!this.closing) {
   for (const symbol of this.observers.keys()) this.release(symbol);
   this.closing = true;
   if (!this.failure) this.worker.postMessage({op:'end'});
  }
  await this.finished;
 }
}
