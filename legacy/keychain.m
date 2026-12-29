#import <Foundation/Foundation.h>
#import <Security/Security.h>
int main(int argc,const char **argv){@autoreleasepool{
 if(argc!=3)return 2;
 NSString *op=@(argv[1]),*account=@(argv[2]);
 NSDictionary *query=@{(__bridge id)kSecClass:(__bridge id)kSecClassGenericPassword,
 (__bridge id)kSecAttrService:@"OCC-Futures",(__bridge id)kSecAttrAccount:account};
 OSStatus status;
 if([op isEqual:@"save"]){
 NSData *data=[[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
 if(!data.length||data.length>65536)return 2;
 status=SecItemUpdate((__bridge CFDictionaryRef)query,(__bridge CFDictionaryRef)@{(__bridge id)kSecValueData:data});
 if(status==errSecItemNotFound){
 NSMutableDictionary *add=[query mutableCopy];add[(__bridge id)kSecValueData]=data;
 status=SecItemAdd((__bridge CFDictionaryRef)add,NULL);
 }
 }else if([op isEqual:@"delete"]){
 status=SecItemDelete((__bridge CFDictionaryRef)query);
 if(status==errSecItemNotFound)return 0;
 }else if([op isEqual:@"exists"]||[op isEqual:@"load"]){
 NSMutableDictionary *find=[query mutableCopy];
 find[(__bridge id)kSecMatchLimit]=(__bridge id)kSecMatchLimitOne;
 find[(__bridge id)kSecReturnData]=@([op isEqual:@"load"]);
 CFTypeRef result=NULL;
 status=SecItemCopyMatching((__bridge CFDictionaryRef)find,&result);
 if(status==errSecSuccess&&result&&[op isEqual:@"load"])[[NSFileHandle fileHandleWithStandardOutput] writeData:(__bridge NSData*)result];
 if(result)CFRelease(result);
 }else return 2;
 if(status==errSecItemNotFound)return 3;
 if(status!=errSecSuccess){fprintf(stderr,"Keychain error %d\n",(int)status);return 1;}
 return 0;
}}
