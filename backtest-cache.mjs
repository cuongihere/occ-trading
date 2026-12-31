const limit=500*1024*1024,ttl=30*86400000;
let db;
function open(){
 return db??=new Promise((resolve,reject)=>{
  const r=indexedDB.open('occ-research-v1',1);
  r.onupgradeneeded=()=>{for(const k of ['bars','meta','jobs'])r.result.createObjectStore(k);};
  r.onerror=()=>reject(r.error);r.onsuccess=()=>resolve(r.result);
 });
}
async function write(names,fn){
 const d=await open();
 return new Promise((resolve,reject)=>{
  const t=d.transaction(names,'readwrite');
  t.oncomplete=()=>resolve();t.onabort=()=>reject(t.error);
  fn(k=>t.objectStore(k));
 });
}
async function get(name,key){
 const d=await open();
 return new Promise((resolve,reject)=>{
  const r=d.transaction(name).objectStore(name).get(key);
  r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
 });
}
export const job=()=>get('jobs','scan');
export const checkpoint=value=>write(['jobs'],s=>value?s('jobs').put(value,'scan'):s('jobs').delete('scan'));
export async function cached(key){
 const row=await get('bars',key);
 if(!row)return null;
 await write(['meta'],s=>s('meta').put({key,time:Date.now(),size:row.length*2},key));
 return JSON.parse(row);
}
export async function trim(clear=false,key=null,data=null){
 let size=0;
 const now=Date.now(),body=key?JSON.stringify(data):null;
 await write(['bars','meta'],s=>{
  const meta=s('meta'),bars=s('bars');
  if(clear){meta.clear();bars.clear();return;}
  if(key){bars.put(body,key);meta.put({key,time:now,size:body.length*2},key);}
  const r=meta.getAll();
  r.onsuccess=()=>{
   for(const m of r.result.sort((a,b)=>b.time-a.time)){
    if(now-m.time>ttl||size+m.size>limit){meta.delete(m.key);bars.delete(m.key);}
    else size+=m.size;
   }
  };
 });
 return size;
}
