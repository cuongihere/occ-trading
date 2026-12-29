if(!Array.prototype.findLast)Object.defineProperty(Array.prototype,'findLast',{configurable:true,writable:true,value:function(predicate,context){
 for(let i=this.length-1;i>=0;i--)if(predicate.call(context,this[i],i,this))return this[i];
}});
const fs=require('fs'),{syncBuiltinESMExports}=require('module');
const original=fs.writeFileSync;
fs.writeFileSync=function(path,data,options){
 original(path,data,options);
 if(options?.flush){const fd=fs.openSync(path,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
};
syncBuiltinESMExports();
const f=require('node-fetch');
globalThis.fetch=f;globalThis.Headers=f.Headers;globalThis.Request=f.Request;globalThis.Response=f.Response;
globalThis.WebSocket=require('ws');
globalThis.structuredClone=x=>require('v8').deserialize(require('v8').serialize(x));
if(!AbortSignal.timeout)AbortSignal.timeout=ms=>{const c=new AbortController();const t=setTimeout(()=>c.abort(),ms);t.unref();return c.signal;};
const http=require('http'),createServer=http.createServer;
http.createServer=function(...args){
 const server=createServer.apply(this,args),sockets=new Set();
 server.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));});
 server.closeAllConnections=()=>{for(const socket of sockets)socket.destroy();};
 return server;
};
syncBuiltinESMExports();
