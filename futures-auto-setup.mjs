import {verifyEmptySymbol} from './futures-flat-proof.mjs';

// The caller holds the session lock for an explicit symbol AUTO request.
// Setting assignments are reconciled by signed reads before the next write.
export async function prepareAutoSymbol(s,{assertCurrent}){
 const {api,symbol}=s,config=JSON.stringify(s.config),leverage=s.config.leverage;
 const current=()=>{
  assertCurrent();
  if(!api||s.api!==api||s.symbol!==symbol||s.environment!=='production'||!s.busy||s.armed||
     JSON.stringify(s.config)!==config)
   throw Error(symbol+' · Kết nối hoặc cấu hình đã đổi trong lúc chuẩn bị AUTO.');
 };
 current();
 if(!Number.isInteger(leverage)||leverage<1||leverage>20)
  throw Error(symbol+' · Đòn bẩy cấu hình phải từ 1x đến 20x.');
 const readFlat=async()=>{
  current();
  const account=await verifyEmptySymbol(s,account=>{
   current();
   if(account?.canTrade!==true)throw Error(symbol+' · Binance chưa xác nhận quyền giao dịch Futures.');
   if(!['CROSSED','ISOLATED'].includes(account.marginType))
    throw Error(symbol+' · Binance chưa trả về chế độ ký quỹ hợp lệ.');
   if(!Number.isInteger(account.leverage)||account.leverage<=0)
    throw Error(symbol+' · Binance chưa trả về đòn bẩy hợp lệ.');
   return account;
  });
  current();return account;
 };
 let account=await readFlat();
 const settings=[
  {field:'marginType',target:'ISOLATED',path:'/fapi/v1/marginType',label:'ký quỹ'},
  {field:'leverage',target:leverage,path:'/fapi/v1/leverage',label:'đòn bẩy'}
 ];
 for(const {field,target,path,label} of settings){
  if(account[field]===target)continue;
  current();
  s.log('AUTO_CONFIG_REQUEST',symbol+' · Đồng bộ '+label+' '+account[field]+' → '+target);
  let acknowledgementError=null;
  try{
   const response=await api.post(path,{symbol,[field]:target});
   if(field==='marginType'?Number(response?.code)!==200:
      response?.symbol!==symbol||Number(response.leverage)!==target)
    acknowledgementError=new Error('Binance trả phản hồi đồng bộ chưa khớp.');
  }catch(error){acknowledgementError=error;}
  current();
  try{account=await readFlat();}
  catch(error){
   current();
   throw Error(symbol+' · Chưa xác minh '+label+' sau khi đồng bộ. '+error.message+
    (acknowledgementError?' · '+acknowledgementError.message:''));
  }
  if(account[field]!==target)
   throw Error(symbol+' · Binance vẫn ở '+label+' '+account[field]+', cần '+target+
    (acknowledgementError?' · '+acknowledgementError.message:'. Đang chờ sàn cập nhật.'));
  s.log('AUTO_CONFIG_VERIFIED',symbol+' · Binance đã xác minh '+label+' '+target);
 }
 current();
 if(account.marginType!=='ISOLATED'||account.leverage!==leverage)
  throw Error(symbol+' · Cấu hình Binance vừa thay đổi, cần ISOLATED và '+leverage+'x trước khi bật AUTO.');
 return account;
}
