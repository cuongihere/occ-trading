// Read fresh exchange evidence for one symbol. The caller owns the operation
// lock and decides what local state may be cleared after this proof succeeds.
export async function verifyEmptySymbol(service,projectAccount=null) {
 const {api,symbol}=service;
 if(!api||!symbol)throw Error('Chưa kết nối Binance để xác minh vị thế');

 let account;
 for(let i=0;i<2;i++){
  account=await service.inspect();
  if(projectAccount)account=await projectAccount(account);
  if(service.api!==api||service.symbol!==symbol||account?.symbol!==symbol)
   throw Error('Kết nối hoặc mã đã đổi khi đối soát '+symbol);
  if(account.dualSidePosition!==false)
   throw Error('Binance chưa xác nhận chế độ One-way cho '+symbol);
  if(account.positionSourcesAgree===true&&account.positionBTC!==0)
   throw Error(symbol+' còn vị thế trên Binance (khối lượng '+account.positionBTC+')');
  if(account.positionSourcesAgree!==true||account.positionBTC!==0||account.accountPositionBTC!==0)
   throw Error('Binance chưa xác nhận '+symbol+' FLAT trên cả tài khoản và positionRisk');
  if(account.openOrders!==0||account.openAlgos!==0)
   throw Error(symbol+' còn lệnh thường hoặc SL/TP trên Binance');
 }
 return account;
}
