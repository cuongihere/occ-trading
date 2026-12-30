import {defaultLiveConfig} from './futures-sizing.mjs';
const $=id=>document.getElementById(id),day=86400000,vn=7*3600000;
const date=t=>new Date(t+vn).toISOString().slice(0,10),stamp=t=>new Date(t+vn).toISOString().slice(0,16).replace('T',' ');
const fmt=x=>Number(x).toLocaleString('vi-VN',{maximumFractionDigits:2}),price=x=>Number(x.toPrecision(10));
const labels={},types={};
function field(parent,k,label,value,options){
 const box=document.createElement('label'),input=document.createElement(options||typeof value==='boolean'?'select':'input');
 labels[k]=label;types[k]=typeof value;box.textContent=label;input.id=k;
 if(typeof value==='boolean')options={true:'Bật',false:'Tắt'};
 if(options)for(const [v,name] of Object.entries(options))input.add(new Option(name,v));
 else if(k==='from'||k==='to')input.type='date';
 else if(typeof value==='number'){input.inputMode='decimal';input.pattern='[0-9]+([.,][0-9]+)?';}
 input.required=true;input.value=value;box.append(input);$(parent).append(box);
}
field('session','symbol','Mã giao dịch','NEARUSDT');
field('session','capital','Vốn đầu kỳ (USDT)',1000);
field('session','days','Khoảng thời gian','30',{7:'7 ngày',30:'30 ngày',90:'90 ngày',365:'1 năm',custom:'Tùy chọn'});
field('session','from','Từ ngày',date(Date.now()-30*day));field('session','to','Đến ngày',date(Date.now()-day));
function dates(){for(const k of ['from','to'])$(k).parentElement.hidden=$(k).disabled=$('days').value!=='custom';}
$('days').onchange=dates;dates();
const fields={
 marginUSDT:['Ký quỹ (USDT)'],leverage:['Đòn bẩy (1–20x)'],side:['Chiều',{BOTH:'LONG & SHORT',LONG:'LONG',SHORT:'SHORT'}],
 entryMode:['Vào lệnh',{MARKET:'MARKET',LIMIT_PULLBACK:'LIMIT'}],slPercent:['SL (%)'],tpMode:['Đơn vị TP',{Percent:'Phần trăm',Points:'Điểm giá'}],
 tp1Val:['TP1'],tp2Val:['TP2'],tp3Val:['TP3'],tp1Qty:['Chốt TP1 (%)'],tp2Qty:['Chốt TP2 (%)'],reverseOnSignal:['Đảo chiều OCC'],
 stepStopEnabled:['Dời SL theo TP'],stepStopBufferPct:['Đệm mỗi lần dời (%)'],continuationEnabled:['Tiếp diễn OCC'],continuationMarginUSDT:['Ký quỹ thêm (USDT)'],continuationMaxAdds:['Số lần thêm tối đa'],
 limitBasis:['Mốc LIMIT',{OCC_TRIGGER:'Giá kích hoạt',M15_CLOSE:'Đóng M15',OCC_CROSS:'Giao cắt'}],limitOffsetPct:['Lệch LIMIT (%)'],limitWaitSeconds:['Chờ LIMIT (giây)']};
for(const [k,[label,opts]] of Object.entries(fields))field('params',k,label,defaultLiveConfig[k],opts);
for(const args of [['fee','Phí mỗi chiều (%)',0.05],['slip','Trượt MARKET (%)',0.02],['maintenance','Ký quỹ duy trì (%)',0.5],['useFunding','Funding lịch sử',true]])field('cost',...args);
const read=k=>types[k]==='boolean'?$(k).value==='true':types[k]==='number'?Number($(k).value.replace(',','.')):$(k).value;
function symbol(){
 const s=$('symbol').value.trim().toUpperCase();
 return $('symbol').value=s.endsWith('USDT')?s:s+'USDT';
}
function load(o){for(const k of Object.keys(labels))if(o[k]!=null)$(k).value=o[k];dates();}
function message(s,bad=false){$('msg').textContent=s;$('msg').className=bad?'down':'';}
$('copy').onclick=async()=>{
 const s=symbol();
 try{
  const data=await (await fetch('/api/unified/status')).json(),row=data.rows.find(r=>r.symbol===s);
  if(!row?.config||symbol()!==s)throw Error('Không tìm thấy cấu hình đã lưu cho '+s);
  for(const k of Object.keys(fields))$(k).value=row.config[k]??defaultLiveConfig[k];
  message('Đã sao chép '+s+' vào bản test.');
 }catch(e){message(e.message,true);}
};
let worker,result,index=0,saved=[];
const key='occ.backtests.v1';
try{saved=JSON.parse(localStorage.getItem(key)||'[]');}catch{}
function stop(){worker?.terminate();worker=null;$('settings').disabled=false;$('cancel').hidden=true;}
$('cancel').onclick=()=>{stop();message('Đã dừng.');};
$('form').onsubmit=e=>{
 e.preventDefault();if(worker)return;
 const s=symbol(),days=read('days'),custom=days==='custom';
 const end=custom?Date.parse(read('to'))-vn+day:Math.floor(Date.now()/900000)*900000;
 const start=custom?Date.parse(read('from'))-vn:end-days*day;
 const config=Object.fromEntries(Object.keys(fields).map(k=>[k,read(k)]));
 const x={symbol:s,start,end,days,from:read('from'),to:read('to'),config,capital:read('capital'),fee:read('fee'),slip:read('slip'),maintenance:read('maintenance'),useFunding:read('useFunding')};
 if(!(x.capital>0&&end>start&&end<=Date.now()))return message('Kiểm tra vốn và ngày kết thúc. Chọn hôm qua hoặc sớm hơn.',true);
 $('report').hidden=true;
 message('Đang tải dữ liệu Binance…');
 worker=new Worker('/bt/backtest-worker.mjs',{type:'module'});
 $('settings').disabled=true;$('cancel').hidden=false;
 worker.onerror=e=>{stop();message(e.message||'Không tải được mô-đun Backtest',true);};
 worker.onmessage=({data})=>{
  if(data.progress)return message(data.progress);
  stop();if(data.error)return message(data.error,true);
  result=data.result;
  const r=result;
  saved.unshift({x,net:r.net,dd:r.dd,total:r.trades.length,wins:r.wins});
  saved=saved.slice(0,20);
  message(x.useFunding?'Hoàn tất · '+data.fundingCount+' kỳ funding'+(!data.fundingCount?' · Không có dữ liệu funding':''):'Hoàn tất · Đã bỏ qua funding');
  try{localStorage.setItem(key,JSON.stringify(saved));}catch{message('Không lưu được lịch sử trên máy.',true);}
  compare();render(x);
 };
 worker.postMessage(x);
};
function table(id,heads,rows){
 const a=document.createElement('table'),head=a.createTHead().insertRow(),body=a.createTBody();
 for(const h of heads){const th=document.createElement('th');th.textContent=h;head.append(th);}
 for(const data of rows){
  const tr=body.insertRow();
  for(const v of data){const td=tr.insertCell();if(v instanceof Node)td.append(v);else td.textContent=v;}
 }
 $(id).replaceChildren(a);
}
function money(x){const b=document.createElement('b');b.textContent=fmt(x);b.className=x<0?'down':'up';return b;}
const rate=(wins,total)=>total?fmt(wins*100/total)+'%':'—';
function compare(){
 $('compare').hidden=!saved.length;
 table('saved',['Bộ','Giao dịch thật','Thời gian VN','Vốn','Ký quỹ','SL %','TP','Tiếp diễn','Lệnh','Thắng','Lãi ròng','ROI','Sụt giảm'],saved.map(({x,net,dd,total,wins},i)=>{
  const c=x.config,b=document.createElement('button');b.textContent='#'+(saved.length-i)+' · '+x.symbol;
  b.onclick=()=>{if(worker)return;load({...x,...c});message('Đã nạp cấu hình. Kỳ nhanh tính lại đến hiện tại.');window.scrollTo(0,0);};
  const apply=document.createElement('button');
  apply.textContent='Nạp vào giao dịch';apply.className='up';
  apply.onclick=()=>reviewLive(x,b.textContent);
  return [b,apply,stamp(x.start)+' → '+stamp(x.end),fmt(x.capital),c.marginUSDT+' × '+c.leverage,c.slPercent,[c.tp1Val,c.tp2Val,c.tp3Val].join('/')+(c.tpMode==='Percent'?'%':' điểm'),c.continuationEnabled?'Bật':'Tắt',total,rate(wins,total),money(net),fmt(net*100/x.capital)+'%',fmt(dd)+'%'];
 }));
}
compare();
function cards(id,pairs){
 $(id).replaceChildren(...pairs.map(([k,v])=>{
  const box=document.createElement('div'),label=document.createElement('small'),value=document.createElement('strong');
  label.textContent=k;value.append(String(v)===v?v:v instanceof Node?v:String(v));box.append(label,value);return box;
 }));
}
function line(id,values,color){
 const lo=Math.min(...values),hi=Math.max(...values);
 const points=values.map((v,i)=>[10+960*i/Math.max(1,values.length-1),153-133*(v-lo)/(hi-lo||1)].join(',')).join(' ');
 $(id).innerHTML='<svg viewBox="0 0 1080 170"><polyline fill="none" stroke="'+color+'" stroke-width="2" points="'+points+'"/><g fill="#bcd2e2"><text x="980" y="24">'+fmt(hi)+'</text><text x="980" y="155">'+fmt(lo)+'</text></g></svg>';
}
function candles(){
 const bars=result.bars.slice(index,index+85),first=bars[0].time,last=bars.at(-1).closeTime;
 $('range').textContent=stamp(first)+' → '+stamp(last);
 $('prev').disabled=!index;$('next').disabled=index+85>=result.bars.length;
 const lo=Math.min(...bars.map(b=>b.low)),hi=Math.max(...bars.map(b=>b.high));
 const y=v=>265-220*(v-lo)/(hi-lo||1);
 const parts=['<svg viewBox="0 0 1150 320">'];
 for(let i=0;i<=4;i++){
  const v=lo+(hi-lo)*i/4;
  parts.push(`<path d="M0 ${y(v)}h1030" stroke="#203145"/><text fill="#a6bbcf" x="1036" y="${y(v)+4}">${price(v)}</text>`);
 }
 bars.forEach((b,i)=>{
  const x=12+i*12;
  parts.push(`<g stroke="${b.close>=b.open?'#51dab1':'#f07485'}"><title>${stamp(b.time)} · O ${b.open} H ${b.high} L ${b.low} C ${b.close}</title><path d="M${x} ${y(b.high)}V${y(b.low)}"/><path stroke-width="8" d="M${x} ${y(b.open)}V${y(b.close)+0.1}"/></g>`);
  if(i%16===0)parts.push(`<text fill="#92abbf" x="${x}" y="306" font-size="12">${stamp(b.time).slice(5)}</text>`);
 });
 const groups=new Map();
 for(const e of result.events)if(e.t>=first&&e.t<=last&&e.type!=='Funding'){
  const i=Math.floor((e.t-first)/900000);
  if(!groups.has(i))groups.set(i,[]);
  groups.get(i).push(e);
 }
 for(const [i,list] of groups){
  const x=12+i*12,b=bars[i],top=list[0].side==='SHORT',color=top?'#ff9f9f':'#96efd0';
  const title=list.map(e=>stamp(e.t)+' '+e.type+' '+e.side+' '+price(e.price)).join(' · ');
  parts.push(`<g fill="${color}"><title>${title}</title><circle cx="${x}" cy="${top?y(b.high)-6:y(b.low)+6}" r="4"/><text x="${x}" y="${top?18:286}" font-size="12">${list[0].type}${list.length>1?' +':''}</text></g>`);
 }
 $('chart').innerHTML=parts.join('')+'</svg>';
}
$('prev').onclick=()=>{index=Math.max(0,index-85);candles();};
$('next').onclick=()=>{index+=85;candles();};
function period(len){
 const sums=new Map();
 for(const e of result.events){
  const k=date(e.t).slice(0,len);sums.set(k,(sums.get(k)||0)+e.pnl);
 }
 table('period',['Kỳ có giao dịch','Đã thực hiện sau phí'],[...sums].reverse().map(([k,v])=>[k,money(v)]));
}
$('daily').onclick=()=>period(10);$('monthly').onclick=()=>period(7);
function render(x){
 const r=result,a=r.trades,n=a.length,pnls=a.map(z=>z.pnl);
 $('title').textContent=x.symbol+' · '+stamp(x.start)+' → '+stamp(x.end)+' · Giờ VN';
 cards('stats',[['Lãi ròng (USDT)',money(r.net)],['ROI',fmt(r.net*100/x.capital)+'%'],['Vốn cuối kỳ',fmt(r.cash)],['Sụt giảm tối đa (1 phút)',fmt(r.dd)+'%'],['Tỷ lệ thắng',rate(r.wins,n)],['Lệnh / Thắng / Thua',[n,r.wins,r.losses].join(' / ')],['Profit factor',r.pf==null?'—':fmt(r.pf)],['Chuỗi thua dài nhất',r.maxLoss],['Lãi lớn nhất',fmt(Math.max(0,...pnls))],['Lỗ lớn nhất',fmt(Math.min(0,...pnls))],['Phí (USDT)',fmt(r.fees)],['Funding ròng',money(r.carry)],['TP1 / TP2 / TP3',[1,2,3].map(i=>r.events.filter(e=>e.type==='TP'+i).length).join(' / ')],['Vào thêm',r.adds],['Bỏ qua / LIMIT hết hạn',r.skipped+' / '+r.expired],['Thanh lý ước tính',a.filter(z=>z.type.startsWith('Thanh')).length]]);
 cards('snapshot',Object.entries({...x.config,capital:x.capital,fee:x.fee,slip:x.slip,maintenance:x.maintenance,useFunding:x.useFunding}).map(([k,v])=>[labels[k],typeof v==='boolean'?v?'Bật':'Tắt':v]));
 line('equity',[x.capital,...r.curve.map(z=>z.equity)],'#69e8bf');line('draw',[0,...r.curve.map(z=>-z.dd)],'#ff8593');
 index=Math.max(0,r.bars.length-85);candles();period(10);
 table('trades',['Mở','Đóng','Chiều','Giá vốn cuối','Giá thoát cuối','Lần thêm','Lý do','Ròng USDT'],a.slice().reverse().map(z=>[stamp(z.start),stamp(z.t),z.side,price(z.entry),price(z.fill),z.adds,z.type,money(z.pnl)]));
 table('events',['Giờ VN','Chiều','Sự kiện','Giá','Khối lượng','SL','Ròng USDT'],r.events.slice().reverse().map(z=>[stamp(z.t),z.side,z.type,price(z.price),z.qty,price(z.stop),money(z.pnl)]));
 $('report').hidden=false;
}

// Bind the target to the immutable run, never to the editable backtest form.
const dialog=$('liveDialog'),confirmLive=$('confirmLive'),dismiss=$('dismiss');
let reviewId=0;
dismiss.onclick=()=>dialog.close();
dialog.oncancel=e=>{if(dismiss.disabled)e.preventDefault();};
function note(text,error=false){
 $('liveNote').textContent=text;$('liveNote').className=error?'down':'up';
}
function display(k,v){
 if(typeof v==='boolean')return v?'Bật':'Tắt';
 return fields[k]?.[1]?.[v]??String(v);
}
async function reviewLive(x,name){
 const id=++reviewId,symbol=x.symbol,keys=Object.keys(defaultLiveConfig);
 $('liveTitle').textContent='Nạp cấu hình thật · '+symbol;
 $('sourceRun').textContent=name+' · '+stamp(x.start)+' → '+stamp(x.end);
 $('diff').replaceChildren();dismiss.disabled=false;dismiss.textContent='Hủy';
 confirmLive.disabled=true;confirmLive.textContent='Lưu cho '+symbol;
 note('Đang kiểm tra '+symbol+'…');dialog.showModal();
 try{
  const config=Object.fromEntries(keys.map(k=>[k,x.config[k]]));
  if(keys.some(k=>typeof config[k]!==typeof defaultLiveConfig[k]))throw Error('Bộ test thiếu dữ liệu. Hãy chạy lại.');
  const data=await (await fetch('/api/unified/status',{cache:'no-store'})).json();
  if(id!==reviewId||!dialog.open)return;
  const row=data.rows.find(r=>r.symbol===symbol);
  if(!row?.config)throw Error('Hãy thêm '+symbol+' trong tab Giao dịch trước khi nạp.');
  const expected={...defaultLiveConfig,...row.config};
  const changed=keys.filter(k=>expected[k]!==config[k]);
  table('diff',['Thông số','Đang lưu','Bộ test'],changed.map(k=>[labels[k],display(k,expected[k]),display(k,config[k])]));
  if(!changed.length){note('Cấu hình '+symbol+' đã trùng khớp.');return;}
  if(row.armed||row.autoRequested)throw Error('Hãy tắt AUTO của '+symbol+' trước khi nạp.');
  if(row.busy||row.protectedPosition||row.pendingLimit||row.continuation?.pending)throw Error(symbol+' đang bận hoặc còn lệnh. Hãy đối soát.');
  note('Kiểm tra '+changed.length+' thay đổi trước khi lưu.');
  confirmLive.disabled=false;
  confirmLive.onclick=async()=>{
   confirmLive.disabled=true;dismiss.disabled=true;note('Đang lưu…');
   try{
    const response=await fetch('/control/unified/backtest-config',{method:'POST',
     headers:{'Content-Type':'application/json','x-occ-local':'1'},
     body:JSON.stringify({symbol,config,expected,confirmation:'APPLY_'+symbol})});
    const {ok,error,result}=await response.json();
    if(!response.ok||!ok)throw Error(error||'Không xác nhận được kết quả lưu.');
    if(result?.symbol!==symbol||keys.some(k=>result.config?.[k]!==config[k]))throw Error('Hãy kiểm tra lại cấu hình trong tab Giao dịch.');
    try{localStorage.setItem('occ.backtest.applied',symbol+':'+Date.now());}catch{}
    note('Đã lưu cho '+symbol+' · AUTO OFF. Kiểm tra đòn bẩy trước khi bật AUTO.');
   }catch(e){note(e.message,true);}
   finally{dismiss.disabled=false;dismiss.textContent='Đóng';}
  };
 }catch(e){if(id===reviewId)note(e.message,true);}
}
