import {defaults,enabled,settings,summary} from './backtest-sideway.mjs';
import {checkpoint,job,trim} from './backtest-cache.mjs';
import {shortlist} from './backtest-scan.mjs';
import {defaultLiveConfig,validateLiveConfig} from './futures-sizing.mjs';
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
field('session','days','Khoảng thời gian','30',{7:'7 ngày',30:'30 ngày',90:'90 ngày',180:'180 ngày',365:'1 năm',custom:'Tùy chọn'});
field('session','from','Từ ngày',date(Date.now()-30*day));field('session','to','Đến ngày',date(Date.now()-day));
function dates(){if($('holdout')&&read('days')!=='custom'&&+read('holdout')>=+read('days'))$('holdout').value=String(Math.floor(+read('days')/5));for(const k of ['from','to'])$(k).parentElement.hidden=$(k).disabled=$('days').value!=='custom';}
$('days').onchange=dates;dates();
const fields={
 marginUSDT:['Ký quỹ (USDT)'],leverage:['Đòn bẩy (1–20x)'],side:['Chiều',{BOTH:'LONG & SHORT',LONG:'LONG',SHORT:'SHORT'}],
 entryMode:['Vào lệnh',{MARKET:'MARKET',LIMIT_PULLBACK:'LIMIT'}],slPercent:['SL (%)'],tpMode:['Đơn vị TP',{Percent:'Phần trăm',Points:'Điểm giá'}],
 tp1Val:['TP1'],tp2Val:['TP2'],tp3Val:['TP3'],tp1Qty:['Chốt TP1 (%)'],tp2Qty:['Chốt TP2 (%)'],reverseOnSignal:['Đảo chiều OCC'],
 stepStopEnabled:['Dời SL theo TP'],stepStopBufferPct:['Đệm mỗi lần dời (%)'],continuationEnabled:['Tiếp diễn OCC'],continuationMarginUSDT:['Ký quỹ thêm (USDT)'],continuationMaxAdds:['Số lần thêm tối đa'],
 limitBasis:['Mốc LIMIT',{OCC_TRIGGER:'Giá kích hoạt',M15_CLOSE:'Đóng M15',OCC_CROSS:'Giao cắt'}],limitOffsetPct:['Lệch LIMIT (%)'],limitWaitSeconds:['Chờ LIMIT (giây)']};
for(const [k,[label,opts]] of Object.entries(fields))field('params',k,label,defaultLiveConfig[k],opts);
for(const args of [['fee','Phí mỗi chiều (%)',0.05],['slip','Trượt MARKET (%)',0.02],['maintenance','Ký quỹ duy trì (%)',0.5],['useFunding','Funding lịch sử',true]])field('cost',...args);
const noiseLabels={cluster:'Lọc cụm giao cắt',crossCount:'Số giao cắt (3–10)',spreadPct:'Biên giá giao cắt tối đa (%)',excursionPct:'Đi thuận tối đa mỗi nhịp (%)',missed:'Lọc chuỗi trượt TP1',missCount:'Số nhịp trượt (2–10)',remember:'Ghi nhớ hướng OCC',breakPct:'Đệm phá vùng (%)'};
for(const [k,label] of Object.entries(noiseLabels))field('noise',k,label,defaults[k]);
$('anti').onclick=()=>{
 for(const k of ['reverseOnSignal','cluster','missed','remember'])$(k).value='true';
 message('Đảo chiều ON · Lọc cả hai tiêu chí. Chỉ áp dụng cho mô phỏng.');
};
$('unfilter').onclick=()=>{$('cluster').value=$('missed').value='false';};
const read=k=>types[k]==='boolean'?$(k).value==='true':types[k]==='number'?Number($(k).value.replace(',','.')):$(k).value;
function symbol(){
 const s=$('symbol').value.trim().toUpperCase();
 return $('symbol').value=s.endsWith('USDT')?s:s+'USDT';
}
function load(o){o={...o,...defaults,...o.sideway};for(const k of Object.keys(labels))if(o[k]!=null)$(k).value=o[k];dates();}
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
let watch=[],mode='single',session=null;
function stop(){$('clearCache').disabled=false;cacheSize();worker?.terminate();worker=null;$('settings').disabled=false;$('cancel').hidden=true;}
$('cancel').onclick=()=>{if(session?.running){pauseScan();return;}stop();message('Đã dừng.');};
$('form').onsubmit=e=>{
 e.preventDefault();if(worker)return;
 const s=symbol(),days=read('days'),custom=days==='custom';
 const end=custom?Date.parse(read('to'))-vn+day:Math.floor(Date.now()/900000)*900000;
 const start=custom?Date.parse(read('from'))-vn:end-days*day;
 const config=Object.fromEntries(Object.keys(fields).map(k=>[k,read(k)]));
 const x={symbol:s,start,end,days,from:read('from'),to:read('to'),config,capital:read('capital'),fee:read('fee'),slip:read('slip'),maintenance:read('maintenance'),useFunding:read('useFunding')};
 if(!(x.capital>0&&end>start&&end<=Date.now()&&end-start<=366*day))return message('Kiểm tra vốn và ngày kết thúc. Chọn hôm qua hoặc sớm hơn.',true);
 try{validateLiveConfig(config);x.sideway=settings(Object.fromEntries(Object.keys(defaults).map(k=>[k,read(k)])));}catch(e){return message(e.message,true);}
 if(!(config.tp1Val<config.tp2Val&&config.tp2Val<config.tp3Val))return message('Cần TP1 < TP2 < TP3',true);
 if(mode!=='single')return research(x);
 runSingle(x);
};
function runSingle(x){
 if(worker)return;
 $('report').hidden=true;result=null;
 message('Đang tải dữ liệu Binance…');
 worker=new Worker('/bt/backtest-worker.mjs',{type:'module'});
 $('settings').disabled=true;$('cancel').hidden=false;
 worker.onerror=e=>{stop();message(e.message||'Không tải được mô-đun Backtest',true);};
 worker.onmessage=({data})=>{
  if(data.progress)return message(data.progress);
  stop();if(data.error)return message(data.error,true);
  result=data.result;
  const r=result;

  message(x.useFunding?'Hoàn tất · '+data.fundingCount+' kỳ funding'+(!data.fundingCount?' · Không có dữ liệu funding':''):'Hoàn tất · Đã bỏ qua funding');
  storeRun(x,{net:r.net,dd:r.dd,total:r.trades.length,wins:r.wins});
  render(x,data.baseline);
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
 table('saved',['Bộ','Quản lý','Giao dịch thật','Thời gian VN','Vốn','Ký quỹ','SL %','TP','Tiếp diễn','Lệnh','Thắng','Lãi ròng','ROI','Sụt giảm'],saved.filter(r=>(r.x.symbol+' '+r.name).toUpperCase().includes($('savedFilter').value.trim().toUpperCase())).map(({x,net,dd,total,wins,id,name,pin})=>{
  const c=x.config,b=document.createElement('button');b.textContent=(pin?'★ ':'')+'#'+id+' · '+x.symbol+(name?' · '+name:'');
  b.onclick=()=>{if(worker)return;modeTo('single');load({...x,...c});message('Đã nạp cấu hình. Kỳ nhanh tính lại đến hiện tại.');window.scrollTo(0,0);};
  const apply=document.createElement('button');
  apply.textContent='Nạp vào giao dịch';apply.className='up';
  if(enabled(x.sideway)){apply.disabled=true;apply.textContent='Sideway · Chỉ test';}
  apply.onclick=()=>reviewLive(x,b.textContent);
  const tools=document.createElement('div');
  tools.append(button('Chạy đúng kỳ',()=>{if(worker)return;modeTo('single');load({...x,...c});runSingle(x);window.scrollTo(0,0);}),button(pin?'Bỏ ghim':'Ghim',()=>historyAction({op:'pin',id,pin:!pin})),
   button('Tên',()=>{const v=prompt('Tên bộ '+x.symbol,name);if(v!==null)historyAction({op:'rename',id,name:v});}),
   button('Xóa',()=>{if(confirm('Xóa '+b.textContent+'?'))historyAction({op:'delete',id});}));
  return [b,tools,apply,stamp(x.start)+' → '+stamp(x.end),fmt(x.capital),c.marginUSDT+' × '+c.leverage,c.slPercent,[c.tp1Val,c.tp2Val,c.tp3Val].join('/')+(c.tpMode==='Percent'?'%':' điểm'),c.continuationEnabled?'Bật':'Tắt',total,rate(wins,total),money(net),fmt(net*100/x.capital)+'%',fmt(dd)+'%'];
 }));
}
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
 const lo=Math.min(...bars.map(b=>Math.min(b.low,b.zone?.low??b.low))),hi=Math.max(...bars.map(b=>Math.max(b.high,b.zone?.high??b.high)));
 const y=v=>265-220*(v-lo)/(hi-lo||1);
 const parts=['<svg viewBox="0 0 1150 320">'];
 for(let i=0;i<=4;i++){
  const v=lo+(hi-lo)*i/4;
  parts.push(`<path d="M0 ${y(v)}h1030" stroke="#203145"/><text fill="#a6bbcf" x="1036" y="${y(v)+4}">${price(v)}</text>`);
 }
 bars.forEach((b,i)=>{
  const x=12+i*12;
  if(b.zone)parts.push(`<rect x="${x-6}" y="${y(b.zone.high)}" width="12" height="${Math.max(1,y(b.zone.low)-y(b.zone.high))}" fill="#ffc75f" fill-opacity=".2"><title>Sideway · ${b.zone.low} – ${b.zone.high}</title></rect>`);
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
function render(x,baseline){
 const r=result,a=r.trades,n=a.length,pnls=a.map(z=>z.pnl);
 $('title').textContent=x.symbol+' · '+stamp(x.start)+' → '+stamp(x.end)+' · Giờ VN';
 cards('stats',[['Lãi ròng (USDT)',money(r.net)],['ROI',fmt(r.net*100/x.capital)+'%'],['Vốn cuối kỳ',fmt(r.cash)],['Sụt giảm tối đa (1 phút)',fmt(r.dd)+'%'],['Tỷ lệ thắng',rate(r.wins,n)],['Lệnh / Thắng / Thua',[n,r.wins,r.losses].join(' / ')],['Profit factor',r.pf==null?'—':fmt(r.pf)],['Chuỗi thua dài nhất',r.maxLoss],['Lãi lớn nhất',fmt(Math.max(0,...pnls))],['Lỗ lớn nhất',fmt(Math.min(0,...pnls))],['Phí (USDT)',fmt(r.fees)],['Funding ròng',money(r.carry)],['TP1 / TP2 / TP3',[1,2,3].map(i=>r.events.filter(e=>e.type==='TP'+i).length).join(' / ')],['Vào thêm',r.adds],['Bỏ qua / LIMIT hết hạn',r.skipped+' / '+r.expired],['Thanh lý ước tính',a.filter(z=>z.type.startsWith('Thanh')).length]]);
 $('sideReport').hidden=!baseline;
 if(baseline){
  const f=r.filter;
  table('pair',['Chế độ','Vị thế','Đảo chiều','Chạm SL','Phí USDT','Sụt giảm','Ròng USDT'],
   [baseline,summary(r)].map((s,i)=>[i?'Bật lọc':'Tắt lọc',s.count,s.reversals,s.sl,fmt(s.fees),fmt(s.dd)+'%',money(s.net)]));
  $('zonesNote').textContent=f.zones.length+' vùng · '+f.blocked+' tín hiệu bị chặn · '+f.breakouts+' lần phá vùng hợp lệ · Chênh lệch lãi ròng '+fmt(r.net-baseline.net)+' USDT. Bấm thời gian để xem vùng vàng trên biểu đồ.';
  table('zones',['Bắt đầu VN','Đáy','Đỉnh','Lý do','Đã chặn','Kết thúc VN','Hướng'],f.zones.map(z=>[
   button(stamp(z.start),()=>{index=Math.max(0,r.bars.findIndex(b=>b.zone?.start===z.start)-8);candles();$('chart').scrollIntoView({block:'center'});}),
   price(z.low),price(z.high),z.reason,z.blocked,z.end?stamp(z.end):'Đang chờ',z.release?z.side:'—']));
 }
 cards('snapshot',Object.entries({...x.config,...x.sideway,capital:x.capital,fee:x.fee,slip:x.slip,maintenance:x.maintenance,useFunding:x.useFunding}).map(([k,v])=>[labels[k],typeof v==='boolean'?v?'Bật':'Tắt':v]));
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
 if(enabled(x.sideway))return message('Bộ Sideway chỉ dùng Backtest.',true);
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

function button(label,fn){
 const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=fn;return b;
}
const fail=e=>message(e.message,true);
let historyQueue=Promise.resolve();
function historyAction(p){
 historyQueue=historyQueue.then(async()=>{
  const resp=await fetch(p?'/control/backtests':'/api/backtests',p?{method:'POST',headers:{'Content-Type':'application/json','x-occ-local':'1'},body:JSON.stringify(p)}:{});
  const data=await resp.json();
  if(!resp.ok||!data.saved)throw Error(data.error||'Không lưu được lịch sử');
  saved=data.saved;watch=data.watch;compare();
  if(p?.op==='import')localStorage.removeItem(key);
  if(p?.op==='add'&&p.name)message('Đã lưu '+p.run.x.symbol+' trên máy.');
  $('watchList').replaceChildren(...watch.map(symbol=>button(symbol+' ×',()=>historyAction({op:'watch',symbol,remove:true}))));
  const selected=new Set(extraIds());
  $('extra').replaceChildren(...saved.map(r=>{
   const b=button('#'+r.id+' '+r.x.symbol+' '+r.name,()=>{b.setAttribute('aria-pressed',String(b.getAttribute('aria-pressed')!=='true'));b.classList.toggle('up');});
   b.dataset.id=r.id;b.setAttribute('aria-pressed',String(selected.has(r.id)));b.classList.toggle('up',selected.has(r.id));return b;
  }));
 }).catch(e=>message('Lịch sử · '+e.message,true));
 return historyQueue;
}
function extraIds(){return [...$('extra').querySelectorAll('[aria-pressed=true]')].map(b=>+b.dataset.id);}
function storeRun(x,r,name=''){
 const {net,dd,total,wins}=r;return historyAction({op:'add',name,run:{x,net,dd,total,wins}});
}
$('savedFilter').oninput=compare;
$('sweep').onclick=()=>{if(confirm('Xóa tất cả bộ chưa ghim, kể cả các mã đang bị ẩn bởi bộ lọc?'))historyAction({op:'clear'});};
async function cacheSize(clear=false){
 try{
  await globalThis.caches?.delete('occ-bars-v1');
  const n=await trim(clear);
  $('cacheSize').textContent='Cache nến ≈ '+fmt(n/1048576)+' / 500 MiB · 30 ngày';
 }catch{$('cacheSize').textContent='Cache không khả dụng';}
}
$('clearCache').onclick=()=>{if(!worker&&confirm('Dọn nến đã tải? Giữ kết quả và phiên quét.'))cacheSize(true);};
function modeTo(next){
 if(worker)return;
 mode=next;
 for(const id of ['single','scan','basket'])$(id).setAttribute('aria-pressed',String(next===id));
 $('research').hidden=mode==='single';$('market').hidden=mode!=='scan';
 $('sets').hidden=mode!=='scan';$('basketHint').hidden=mode!=='basket';
 $('symbol').disabled=$('symbol').parentElement.hidden=mode!=='single';
 $('copy').hidden=mode!=='single';
 for(const id of ['scope','minVolume','minAge','holdout','finalists','symbols']){
  const hide=id==='symbols'?mode==='single'||(mode==='scan'&&read('scope')!=='custom'):mode!=='scan';
  $(id).disabled=$(id).parentElement.hidden=hide;
 }
 $('run').textContent={single:'Chạy Backtest',scan:'Quét mới',basket:'Test danh mục'}[mode];
 $('basketResult').hidden=mode!=='basket'||!$('basketTable').childElementCount;
 $('report').hidden=mode!=='single'||!result;
}
for(const args of [['scope','Phạm vi','all',{all:'Toàn sàn',50:'Top 50',100:'Top 100',custom:'Danh sách riêng'}],
 ['minVolume','KL 24h tối thiểu (triệu USDT)',20],['minAge','Tuổi tối thiểu (ngày)',180],['holdout','Ngày kiểm chứng',7],['finalists','Số mã vòng M1',30],['symbols','Mã, cách nhau bằng dấu phẩy','NEAR, BTC, ETH']])field('options',...args);
for(const args of [['minPF','PF tối thiểu',0],['maxDD','Sụt giảm tối đa (%)',100],['minCount','Số lệnh tối thiểu',0],['minMonths','Tháng dương tối thiểu',0],['onlyGreen','Kiểm chứng dương',false],['noLiq','Loại thanh lý',false]]){
 field('rankFilters',...args);$(args[0]).oninput=()=>rank();
}
for(const id of ['single','scan','basket'])$(id).onclick=()=>modeTo(id);
$('scope').onchange=()=>modeTo(mode);
$('useWatch').onclick=()=>{
 if(worker||!watch.length)return message('Cần danh sách theo dõi và phiên đang rảnh.',true);
 $('scope').value='custom';$('symbols').value=watch.join(', ');modeTo(mode==='basket'?'basket':'scan');window.scrollTo(0,0);
};
function symbols(){
 return [...new Set(read('symbols').toUpperCase().split(/[\s,;]+/).filter(Boolean).map(s=>s.endsWith('USDT')?s:s+'USDT'))];
}
function begin(){
 worker=new Worker('/bt/backtest-worker.mjs',{type:'module'});
 $('settings').disabled=true;$('cancel').hidden=false;
 $('clearCache').disabled=true;
}
function research(x){
 const list=symbols();
 if(![x.fee,x.slip,x.maintenance].every(v=>v>=0&&v<10))return message('Phí, trượt giá và ký quỹ duy trì phải dưới 10%.',true);
 if(mode==='basket'){
  if(list.length<2||list.length>10||list.length*(x.end-x.start)/60000>1600000)return message('Chọn 2–10 mã, tối đa 1,6 triệu nến. Hãy giảm số ngày hoặc số mã.',true);
  begin();$('basketResult').hidden=true;
  worker.onerror=e=>{stop();fail(e);};
  worker.onmessage=({data})=>{
   if(data.progress)return message(data.progress);
   stop();if(data.error)return message(data.error,true);
   const r=data.portfolio;
   cards('basketStats',[['Vốn ban đầu',fmt(x.capital)],['Lãi ròng',money(r.net)],['ROI',fmt(100*r.net/x.capital)+'%'],['Sụt giảm tối đa',fmt(r.dd)+'%'],['Ký quỹ lớn nhất',fmt(r.maxMargin)],['Khả dụng nhỏ nhất',fmt(r.lowest)]]);
   line('basketChart',[x.capital,...r.curve],'#69e8bf');
   table('basketTable',['Mã','Vị thế','Bỏ qua','Chặn nhiễu','Phí','Funding','Lãi ròng'],r.rows.map(a=>[a.symbol,a.total,a.skipped,a.blocked,fmt(a.fees),money(a.carry),money(a.net)]));
   $('basketResult').hidden=false;message('Danh mục · '+stamp(x.start)+' → '+stamp(x.end));
  };
  worker.postMessage({...x,mode:'portfolio',symbols:list});return;
 }
 const scope=read('scope'),holdout=read('holdout'),finalists=read('finalists');
 if(scope==='custom'&&!list.length)return message('Nhập danh sách mã.',true);
 if(!Number.isInteger(holdout)||holdout<0||holdout*day>=x.end-x.start||!Number.isInteger(finalists)||finalists<1||finalists>1000)return message('Kỳ kiểm chứng phải ngắn hơn kỳ test. Vòng M1 cần 1–1000 mã.',true);
 const configs=[{name:'Hiện tại',config:x.config,sideway:x.sideway},...saved.filter(r=>extraIds().includes(r.id)).map(r=>({name:'#'+r.id+' '+r.name,config:r.x.config,sideway:r.x.sideway}))];
 if(configs.length>5)return message('Chỉ chọn thêm tối đa 4 bộ.',true);
 if(session&&!confirm('Thay phiên quét cũ? Các bộ đã lưu và ghim vẫn được giữ.'))return;
 session={x,scope,holdout,finalists,configs,minAge:read('minAge'),minVolume:read('minVolume'),symbols:list,at:Date.now(),queue:null,
  phase:configs.some(c=>c.config.entryMode==='LIMIT_PULLBACK')?'M1':'M15',rows:[],errors:[],pos:0};
 resumeScan();
}
function controls(){
 const j=session;
 $('resume').hidden=!j||j.running||j.done;$('pause').hidden=!j?.running;$('forget').hidden=!j||j.running;
 $('progress').max=j?.queue?.length||1;$('progress').value=j?.pos||0;
 $('scanState').textContent=j?[j.done?'Hoàn tất':j.running?'Đang quét':'Đã dừng',j.phase,j.pos+'/'+(j.queue?.length||0)+' mã',j.configs.length+' bộ',stamp(j.x.start)+' → '+stamp(j.x.end),j.holdout+' ngày kiểm chứng',j.eta||''].join(' · '):'Sẵn sàng';
}
function pauseScan(reason='Đã tạm dừng. Tiếp tục từ mã chưa xong.'){
 if(!session)return;
 session.running=false;session.eta='';stop();controls();rank();message(reason,true);
 checkpoint(session).catch(fail);
}
$('pause').onclick=()=>pauseScan();
$('forget').onclick=()=>{
 if(!worker&&confirm('Xóa phiên quét và bảng xếp hạng?')){
  session=null;checkpoint(null).catch(fail);controls();rank();
 }
};
$('resume').onclick=()=>{if(!worker)resumeScan();};
function resumeScan(){
 const j=session;
 if(!j||j.done||worker)return;
 begin();j.running=true;j.eta='';controls();rank();
 const active=worker;
 let since=Date.now(),base=j.pos;
 function dispatch(){
  if(worker!==active)return;
  controls();
  if(!j.queue){
   message('Lấy danh sách hợp đồng USDT-M…');
   return active.postMessage({mode:'universe',scope:j.scope,symbols:j.symbols,minVolume:j.minVolume,minAge:j.minAge,start:j.x.start,at:j.at});
  }
  const symbol=j.queue[j.pos];
  message('Đang kiểm tra '+symbol);
  active.postMessage({...j.x,mode:'scan',symbol,holdout:j.holdout,configs:j.configs,coarse:j.phase==='M15'});
 }
 active.onerror=e=>{if(active===worker)pauseScan(e.message||'Không tải được worker');};
 active.onmessage=async({data})=>{
  if(active!==worker)return;
  if(data.progress)return message(data.progress);
  if(data.error&&(!j.queue||/HTTP (418|429|403|451|5\d\d)|fetch|network|timeout|timed out/i.test(data.error)))return pauseScan('Tạm dừng · '+data.error);
  if(data.all){
   if(!data.all.length)return pauseScan('Không có mã phù hợp. Kiểm tra tuổi, khối lượng và danh sách mã.');
   j.queue=data.all;
   if(j.scope==='custom')for(const symbol of j.symbols)if(!j.queue.includes(symbol))j.errors.push([symbol,'Lọc','Không có hợp đồng hợp lệ hoặc chưa đạt bộ lọc']);
  }else{
   if(data.error)j.errors.push([j.queue[j.pos],j.phase,data.error]);
   else {j.rows.push(...data.rows);for(const error of data.errors||[])j.errors.push([j.queue[j.pos],j.phase,error]);}
   j.pos++;
   j.eta='Còn khoảng '+Math.ceil((Date.now()-since)*(j.queue.length-j.pos)/((j.pos-base)*60000))+' phút ở vòng này';
   if(j.pos===j.queue.length){
    const next=j.phase==='M15'?shortlist(j.rows,j.finalists):[];
    if(next.length){
     j.rows=[];j.phase='M1';j.queue=next;j.pos=0;since=Date.now();base=0;j.eta='';
    }else{j.done=true;j.running=false;j.eta='';}
   }
  }
  try{await checkpoint(j);}catch(e){return pauseScan('Không lưu được tiến độ · '+e.message);}
  if(active!==worker)return;
  if(j.done||j.pos%5===0)rank();
  if(j.done){stop();controls();message('Đã quét xong · '+j.errors.length+' lỗi dữ liệu.');return;}
  dispatch();
 };
 dispatch();
}
function rank(){
 const j=session;
 for(const id of ['ranking','months','scanConfig','errors','rankCount'])$(id).replaceChildren();
 $('errorsTitle').textContent='Mã bị bỏ qua · '+(j?.errors.length||0);
 if(!j)return;
 table('errors',['Mã','Vòng','Lý do'],j.errors);
 const ranked=j.rows.filter(r=>r.pf>=read('minPF')&&r.dd<=read('maxDD')&&r.total>=read('minCount')&&r.positive>=read('minMonths')&&(!read('onlyGreen')||r.test?.net>0)&&(!read('noLiq')||!(r.liquid||r.test?.liquid)))
 .sort((a,b)=>b.score-a.score||b.roi-a.roi);
 $('rankCount').textContent=(j.phase==='M15'?'Sơ bộ M15':'Chi tiết M1')+' · '+ranked.length+'/'+j.rows.length+' kết quả · Điểm, ROI, DD và PF của kỳ đầu · Kỳ kiểm chứng '+j.holdout+' ngày';
 const pct=n=>fmt(n)+'%';
 table('ranking',['Mã','Bộ','Điểm','Chặn nhiễu','Đảo chiều','SL','Lãi USDT','ROI','DD','PF','Lệnh','Thắng','Tháng lãi','ROI kiểm chứng','DD kiểm chứng','Chi tiết','Thao tác'],ranked.map(r=>{
  const {name,config,sideway}=j.configs[r.i],x={...j.x,symbol:r.symbol,config,sideway};
  const actions=document.createElement('div');
  actions.append(button('Theo dõi',()=>historyAction({op:'watch',symbol:r.symbol})));
  if(j.phase==='M1'){
   const first={...x,end:x.end-j.holdout*day};
   if(r.test)actions.append(button('Xem kiểm chứng',()=>{if(worker)return message('Tạm dừng quét trước khi xem.',true);modeTo('single');load({...x,...config});runSingle({...x,start:first.end});}));
   actions.append(button('Xem kỳ đầu',()=>{if(worker)return message('Tạm dừng quét trước khi xem.',true);modeTo('single');load({...x,...config});runSingle(first);}),
    button('Lưu bộ',()=>storeRun(first,r,name+' · Kỳ đầu')),
    ...(enabled(sideway)?[]:[button('Nạp vào giao dịch',()=>reviewLive(first,name+' · '+r.symbol))]));
  }
  const detail=button('Theo tháng',()=>{
   table('months',['Tháng VN','ROI trên vốn đầu kỳ','Kỳ'],[...Object.entries(r.months).map(([k,v])=>[k,money(v),'Kỳ đầu · %']),...Object.entries(r.test?.months||{}).map(([k,v])=>[k,money(v),'Kiểm chứng · %'])]);
   cards('scanConfig',[['Mã',r.symbol],['Bộ',name],['Chuỗi thua',r.streak],['Thanh lý',r.liquid||r.test?.liquid?'Có':'Không'],...Object.entries({...config,...sideway}).map(([k,v])=>[labels[k],display(k,v)])]);
   $('months').parentElement.open=true;$('months').scrollIntoView({block:'nearest'});
  });
  return [r.symbol,name+(enabled(sideway)?' · Lọc':''),r.score,r.blocked??'—',r.reversals??'—',r.sl??'—',money(r.net),pct(r.roi),pct(r.dd),r.pf===Infinity?'∞':fmt(r.pf),r.total,rate(r.wins,r.total),r.positive+'/'+Object.keys(r.months).length,r.test?money(r.test.roi):'—',r.test?pct(r.test.dd):'—',detail,actions];
 }));
}
modeTo('single');controls();cacheSize();
let legacy;
try{legacy=JSON.parse(localStorage.getItem(key)||'[]');}catch{}
historyAction(Array.isArray(legacy)&&legacy.length?{op:'import',runs:legacy}:null);
job().then(j=>{
 if(!j||session)return;
 session={...j,running:false,eta:''};controls();rank();
 $('scan').textContent='Quét toàn sàn · Có phiên đã lưu';
}).catch(()=>message('Trình duyệt chưa cho phép lưu phiên quét.',true));
