import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {WindowsCredentialVault} from './futures-credential-vault.mjs';
import {TelegramMarket} from './telegram-market.mjs';
const nonce=()=>randomBytes(12).toString('hex');
function chartButton(symbol){
 const url=new URL('https://www.tradingview.com/chart/');
 url.searchParams.set('symbol','BINANCE:'+symbol+'.P');
 url.searchParams.set('interval','15');
 return {text:'📈 TradingView',url:url.href};
}
const vn=t=>new Date(t+25200000).toISOString().slice(11,16);
async function api(token,method,body,signal){
 let result;
 try{
  const response=await fetch('https://api.telegram.org/bot'+token+'/'+method,{method:'POST',
   redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(24000)]),
   headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  result=await response.json();
 }catch{throw Error('Không kết nối được Telegram');}
 if(!result.ok)throw Error(result.error_code===409?'Bot đang dùng webhook hoặc được app khác sử dụng':'Telegram lỗi '+result.error_code);
 return result.result;
}
export class TelegramOCC{
 constructor({dir,trader=null,clock=Date.now,send=api,vault=new WindowsCredentialVault(resolve(dir,'telegram.dpapi')),profile=()=>null,configured=()=>false}){
  this.trader=trader;this.clock=clock;this.send=send;this.vault=vault;this.configured=configured;this.profile=profile;
  this.error='';this.reset();
 }
 reset(){
  this.abort?.abort();this.market?.stop();this.abort=new AbortController();
  this.management=null;this.controls=new Map();this.grant=null;this.tickets=new Map();this.offered=new Map();this.token=null;this.chat=null;this.pair=null;this.pending=new Map();this.queue=[];
  this.offset=0;this.selection=null;this.market=null;this.polling=false;this.sending=false;
  this.nextPoll=0;this.nextSend=0;this.sent=0;
 }
 call(method,body){return this.send(this.token,method,body,this.abort.signal);}
 trading(){
  if(this.grant&&this.grant.account!==this.trader.account())this.grant=null;
  return !!this.grant;
 }
 managing(){
  if(this.management&&this.management.account!==this.trader.account()){
   this.management=null;this.controls.clear();
  }
  return !!this.management;
 }
 status(){
  return {managing:this.managing(),trading:this.trading(),chat:this.chat,connected:!!this.chat,stored:this.vault.exists(),enabled:!!this.market,
   pairing:!!this.pair,username:this.username,stats:this.market?.stats,error:this.error,
   sent:this.sent,blocked:this.market?.blocked||0};
 }
 async control(p){
  if(p.action==='manage-off'){this.management=null;this.controls.clear();}
  else if(p.action==='manage-on'){
   const account=this.trader?.account();
   if(!account||!this.chat||p.chat!==this.chat||p.confirm!==true)throw Error('Kiểm tra chat đã ghép và kết nối Binance Futures');
   this.management={account};this.controls.clear();
  }
  else if(p.action==='trade-off'){this.grant=null;this.tickets.clear();}
  else if(p.action==='trade-on'){
   const account=this.trader?.account();
   if(!account||!this.chat||p.chat!==this.chat||p.confirm!==true)throw Error('Kiểm tra chat đã ghép và kết nối Binance Futures thật');
   this.grant={account};this.tickets.clear();
  }
  else if(p.action==='forget'){this.reset();this.vault.delete();this.error='';this.username=null;}
  else if(p.action==='stop'){this.reset();this.error='';}
  else if(p.action==='start'){
   if(this.token)throw Error('Dừng phiên Telegram trước khi kết nối lại');
   if(p.remember!==true&&p.remember!==false)throw Error('Thiếu lựa chọn lưu token');
   const saved=p.token?null:this.vault.load();
   const token=p.token||saved?.apiKey;
   if(typeof token!=='string'||!/^\d{5,16}:[\w-]{25,100}$/.test(token))throw Error('Kiểm tra Bot Token');
   this.reset();this.error='';this.token=token;
   const generation=this.abort;
   try{
    const bot=await this.call('getMe',{});
    if(generation!==this.abort)return this.status();
    if(!bot?.is_bot||!bot.username)throw Error('Bot không hợp lệ');
    this.username=bot.username;
    if(saved)this.activate(saved.apiSecret.slice(5));
    else{
     this.pair={code:nonce(),until:this.clock()+300000,remember:p.remember};
     return {...this.status(),code:this.pair.code};
    }
   }catch(e){if(generation===this.abort)this.reset();throw e;}
  }else if(p.action==='test'){
   if(!this.chat)throw Error('Chưa ghép Telegram');
   await this.call('sendMessage',{chat_id:this.chat,text:'OCC · Tin thử NEARUSDT M15. Bấm TradingView để xem biểu đồ. Không có lệnh nào được gửi.',reply_markup:{inline_keyboard:[[chartButton('NEARUSDT')]]}});
  }else throw Error('Thao tác Telegram không hợp lệ');
  return this.status();
 }
 activate(chat){
  if(!/^[1-9]\d{0,15}$/.test(chat))throw Error('Chat riêng không hợp lệ');
  this.chat=chat;this.pair=null;
  this.market=new TelegramMarket({clock:this.clock,emit:s=>this.enqueue(s)});
 }
 enqueue(signal){
  if(!this.chat||signal.time>this.clock()||this.clock()-signal.time>=120000)return;
  const id=nonce();
  const key=signal.symbol+':'+signal.time;
  if(this.offered.has(key))return;
  this.offered.set(key,signal.time);
  this.pending.set(id,{...signal,grant:this.trading()?this.grant:null});this.queue.push(id);
 }
 async flush(){
  if(this.sending||!this.chat||this.clock()<this.nextSend)return;
  for(const [id,c] of this.controls)if(this.clock()-c.time>=120000)this.controls.delete(id);
  for(const [id,s] of this.pending)if(this.clock()-s.time>=120000)this.pending.delete(id);
  for(const [key,time] of this.offered)if(this.clock()-time>=120000)this.offered.delete(key);
  for(const [key,t] of this.tickets)if(this.clock()-t.time>=120000)this.tickets.delete(key);
  const ids=this.queue.splice(0,8).filter(id=>this.pending.has(id));
  if(!ids.length)return;
  this.sending=true;
  const generation=this.abort;
  try{
   const rows=ids.map(id=>this.pending.get(id));
   const text=['OCC · M15 · '+vn(rows[0].time)+' VN',...rows.map(s=>
    (s.side==='LONG'?'🟢 ':'🔴 ')+s.symbol+' '+s.side+' · '+s.candleClose),
    'Chọn mã để xem · hiệu lực 120 giây từ lúc đóng nến.'].join('\n');
   const reply_markup={inline_keyboard:rows.map((s,i)=>[{text:(s.grant?'Xem lệnh ':'Chọn ')+s.symbol+' · '+s.side,callback_data:'pick:'+ids[i]},chartButton(s.symbol)])};
   const sent=await this.call('sendMessage',{chat_id:this.chat,text,reply_markup});
   if(generation===this.abort){
    for(const s of rows)s.messageId=sent.message_id;
    this.sent+=rows.length;
   }
  }catch(e){if(generation===this.abort)this.error=e.message+' · Không gửi được '+ids.length+' tín hiệu';}
  finally{if(generation===this.abort){this.sending=false;this.nextSend=this.clock()+1050;}}
 }
 async tradeCallback(cb,item,action){
  const generation=this.abort,grant=item.grant;
  const current=()=>{
   if(!this.trading()||grant!==this.grant||generation!==this.abort||
      this.clock()<item.time||this.clock()-item.time>=120000)throw Error('Hết hạn');
  };
  const answer=text=>this.call('answerCallbackQuery',{callback_query_id:cb.id,text,show_alert:true});
  try{current();}catch{return answer('Quyền đặt lệnh đã thay đổi hoặc tín hiệu hết hạn');}
  if(action==='cancel')return answer('Đã hủy yêu cầu');
  if(action==='pick'){
   const {grant:unused,messageId,...signal}=item;
   let ticket;
   try{ticket=this.trader.preview(signal);}
   catch{return answer('Không thể vào lệnh. Kiểm tra AUTO, vị thế, chiều và cấu hình mặc định trên OCC.');}
   await answer('Xem thông số trong tin tiếp theo. Chưa gửi lệnh.');
   if(generation!==this.abort||grant!==this.grant)return;
   const id=nonce();
   const sent=await this.call('sendMessage',{chat_id:this.chat,text:ticket.text,
    reply_markup:{inline_keyboard:[[{text:'Xác nhận '+signal.side+' '+signal.symbol+' + AUTO',callback_data:'trade:'+id}],
     [{text:'Hủy',callback_data:'cancel:'+id},chartButton(signal.symbol)]]}});
   if(generation===this.abort&&grant===this.grant)
    this.tickets.set(id,{ticket,grant,time:item.time,messageId:sent.message_id});
   return;
  }
  await answer('OCC đang kiểm tra lệnh. Không gửi lại.');
  let result;
  try{current();result=await this.trader.execute(item.ticket,current);}
  catch{result='Chưa xác nhận thành công. Kiểm tra Binance, AUTO và nhật ký OCC trước khi thao tác tiếp.';}
  if(generation===this.abort)await this.call('sendMessage',{chat_id:this.chat,text:item.ticket.signal.symbol+' '+item.ticket.signal.side+' · '+result});
 }
 async autoMenu(){
  const chat_id=this.chat;
  if(!this.managing())return this.call('sendMessage',{chat_id,text:'Bật quyền quản lý AUTO trong tab Telegram trên OCC trước.'});
  const grant=this.management,time=this.clock(),buttons=[],records=[],lines=['OCC · Quản lý AUTO · Nút có hiệu lực 120 giây'];
  const add=(row,remove,text)=>{
   const id=nonce();
   records.push([id,{grant,row,remove,time}]);
   return {text,callback_data:'manage:'+id};
  };
  for(const row of this.trader.autoRows()){
   const {symbol,state,note}=row;
   lines.push(symbol+' · AUTO '+state+(note?' · '+note:''));
   const r=[];
   if(state!=='OFF'||row.s.pendingLimit)r.push(add(row,false,'Tắt '+symbol));
   if(symbol!=='BTCUSDT')r.push(add(row,true,(state==='OFF'?'Xóa ':'Tắt & xóa ')+symbol));
   if(r.length)buttons.push(r);
  }
  const sent=await this.call('sendMessage',{chat_id,text:lines.join('\n'),
   reply_markup:buttons.length?{inline_keyboard:buttons}:undefined});
  if(grant!==this.management)return;
  this.controls.clear();
  for(const [id,c] of records)this.controls.set(id,{...c,messageId:sent.message_id});
 }
 async autoCallback(cb,allowed){
  const [,action,id]=/^(manage|apply|dismiss):([a-f0-9]{24})$/.exec(cb.data)||[];
  const c=this.controls.get(id),generation=this.abort;
  const answer=text=>this.call('answerCallbackQuery',{callback_query_id:cb.id,text,show_alert:true});
  const current=()=>{
   if(!this.managing()||this.management!==c.grant||this.clock()<c.time||this.clock()-c.time>=120000)
    throw Error('Quyền quản lý đã đổi hoặc nút hết hạn');
  };
  if(!allowed||!c||!c.messageId||c.messageId!==cb.message.message_id||
     (action==='manage')===!!c.confirm)return answer('Nút không hợp lệ. Gửi /auto để xem lại.');
  this.controls.delete(id);
  try{current();}catch{return answer('Nút hết hạn. Gửi /auto để xem lại.');}
  if(action==='dismiss')return answer('Đã hủy');
  const {symbol}=c.row,chat_id=this.chat;
  await answer(action==='manage'?'Kiểm tra trước khi xác nhận':'Đang xử lý '+symbol);
  if(generation!==this.abort||c.grant!==this.management)return;
  if(action==='manage'){
   const key=nonce(),label=(c.remove?'Tắt AUTO và xóa ':'Tắt AUTO ')+symbol;
   const text=label+'? Giữ vị thế và SL/TP. Khi tắt AUTO, OCC sẽ yêu cầu hủy LIMIT vào lệnh đang chờ.'+
    (c.remove?' Chỉ xóa khi Binance xác nhận hết vị thế và sạch lệnh. Nếu chưa xóa được, AUTO vẫn tắt.':'');
   const sent=await this.call('sendMessage',{chat_id,text,reply_markup:{inline_keyboard:[
    [{text:'Xác nhận · '+label,callback_data:'apply:'+key}],[{text:'Hủy',callback_data:'dismiss:'+key}]]}});
   if(c.grant===this.management)this.controls.set(key,{...c,confirm:true,messageId:sent.message_id});
   return;
  }
  let result;
  try{current();result=await this.trader.manage(c.row,c.remove,current);}
  catch{result='Chưa xác minh kết quả. Kiểm tra lại trên OCC.';}
  if(generation===this.abort)await this.call('sendMessage',{chat_id,text:symbol+' · '+result+' Gửi /auto để cập nhật.'});
 }
 async update(u){
  const m=u.message;
  if(this.pair&&this.clock()<this.pair.until&&m?.chat?.type==='private'&&m.from?.id===m.chat.id&&!m.from.is_bot&&m.text==='/start '+this.pair.code){
   const chat=String(m.chat.id);
   if(this.pair.remember)this.vault.save({apiKey:this.token,apiSecret:'chat:'+chat});
   else this.vault.delete();
   this.activate(chat);
   await this.call('sendMessage',{chat_id:chat,text:'Đã ghép OCC. Đang đồng bộ toàn sàn USDT-M. Chỉ báo tín hiệu M15 mới.'});
   return;
  }
  if(this.chat&&m?.chat?.type==='private'&&String(m.chat.id)===this.chat&&
     String(m.from?.id)===this.chat&&!m.from.is_bot&&m.text?.trim()==='/auto')return this.autoMenu();
  const cb=u.callback_query;
  if(!cb)return;
  const [,action,id]=/^(pick|trade|cancel):([a-f0-9]{24})$/.exec(cb.data)||[];
  const items=action==='pick'?this.pending:this.tickets,s=items.get(id);
  const allowed=this.chat&&cb.message?.chat?.type==='private'&&String(cb.from?.id)===this.chat&&String(cb.message.chat.id)===this.chat;
  if(/^(manage|apply|dismiss):/.test(cb.data))return this.autoCallback(cb,allowed);
  let text='Nút không hợp lệ hoặc đã hết hạn';
  if(allowed&&s&&s.messageId&&s.messageId===cb.message.message_id&&this.clock()>=s.time&&this.clock()-s.time<120000){
   items.delete(id);
   if(s.grant)return this.tradeCallback(cb,s,action);
   this.selection={id,symbol:s.symbol,time:s.time,side:s.side,price:s.candleClose};
   const c=this.profile(s.symbol);
   text=this.configured(s.symbol)?'Đã chọn '+s.symbol+' trên OCC. Chưa gửi lệnh.':
    'Đã điền '+s.symbol+' trên OCC. '+(c?'Bấm Thêm mã trên máy.':'Cần thêm mã và cài thông số.');
   if(c)text+='\n'+(c.shared?'Mặc định':'Cài riêng')+' · '+c.marginUSDT+' USDT × '+c.leverage+' · SL '+c.slPercent+'%';
  }
  await this.call('answerCallbackQuery',{callback_query_id:cb.id,text,show_alert:true});
 }
 async poll(){
  if(this.polling||!this.token||this.clock()<this.nextPoll)return;
  const generation=this.abort;
  this.polling=true;
  try{
   const updates=await this.call('getUpdates',{offset:this.offset,timeout:12,allowed_updates:['message','callback_query']});
   for(const u of updates){
    if(generation!==this.abort)return;
    this.offset=u.update_id+1;
    await this.update(u);
   }
  }catch(e){if(generation===this.abort){this.error=e.message;this.nextPoll=this.clock()+10000;}}
  finally{if(generation===this.abort)this.polling=false;}
 }
 async tick(){
  if(!this.token)return;
  if(this.pair&&this.pair.until<=this.clock()){this.reset();this.error='Mã ghép đã hết hạn';return;}
  if(this.selection&&this.clock()-this.selection.time>=120000)this.selection=null;
  await Promise.all([this.market?.tick(),this.flush(),this.poll()]);
 }
}
