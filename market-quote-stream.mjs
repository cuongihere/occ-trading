// Local dashboard subscribers share the quote already maintained by each Binance feed.
export class MarketQuoteStream {
 constructor(snapshot){
  this.snapshot=snapshot;
  this.groups=new Map();
  this.timer=null;
 }

 subscribe(symbol,res){
  res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8',
   'Cache-Control':'no-store','X-Accel-Buffering':'no'});
  const clients=this.groups.get(symbol)??new Set();
  this.groups.set(symbol,clients);
  const client={res,frame:null,lastWrite:0,blocked:false};
  clients.add(client);
  const drain=()=>{
   client.blocked=false;
   this.publish(symbol);
  };
  const remove=()=>{
   clients.delete(client);
   res.off('close',remove);
   res.off('error',remove);
   res.off('drain',drain);
   if(!clients.size)this.groups.delete(symbol);
   if(!this.groups.size){clearInterval(this.timer);this.timer=null;}
  };
  res.once('close',remove);
  res.once('error',remove);
  res.on('drain',drain);
  if(!this.timer){
   // Expire old quotes even if Binance stops sending events altogether.
   this.timer=setInterval(()=>{for(const symbol of this.groups.keys())this.publish(symbol);},1000);
   this.timer.unref();
  }
  this.publish(symbol);
 }

 publish(symbol){
  const clients=this.groups.get(symbol);
  if(!clients)return;
  const frame='data: '+JSON.stringify(this.snapshot(symbol))+'\n\n';
  const now=Date.now();
  for(const client of clients){
   const {res}=client;
   if(client.blocked||res.destroyed||res.writableEnded)continue;
   const changed=frame!==client.frame;
   if(!changed&&now-client.lastWrite<15000)continue;
   // Skip intermediate ticks while the socket is backpressured. drain publishes the latest.
   try{
    client.blocked=!res.write(changed?frame:': keep-alive\n\n');
    client.frame=frame;
    client.lastWrite=now;
   }catch{res.destroy();}
  }
 }

 close(){
  for(const [symbol,clients] of this.groups){
   this.publish(symbol);
   for(const {res} of clients)res.end();
  }
  clearInterval(this.timer);
  this.timer=null;
 }
}
