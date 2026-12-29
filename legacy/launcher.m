#import <Cocoa/Cocoa.h>
int main(){@autoreleasepool{
 [NSApplication sharedApplication];
 NSString *root=[[[NSBundle mainBundle] resourcePath] stringByAppendingPathComponent:@"app"];
 NSString *data=[NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/OCC-Futures"];
 [[NSFileManager defaultManager] createDirectoryAtPath:data withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions:@0700} error:nil];
 NSString *log=[data stringByAppendingPathComponent:@"launcher.log"];
 if(![[NSFileManager defaultManager] fileExistsAtPath:log])[[NSFileManager defaultManager] createFileAtPath:log contents:nil attributes:@{NSFilePosixPermissions:@0600}];
 NSFileHandle *handle=[NSFileHandle fileHandleForWritingAtPath:log];[handle seekToEndOfFile];
 NSTask *task=[[NSTask alloc]init];task.launchPath=@"/bin/bash";task.arguments=@[[root stringByAppendingPathComponent:@"START_MACOS.command"]];
 task.standardOutput=handle;task.standardError=handle;
 @try{[task launch];} @catch(NSException *e){
 NSAlert *alert=[[NSAlert alloc]init];alert.messageText=@"Không mở được OCC";alert.informativeText=e.reason;[alert runModal];return 1;
 }
 return 0;
}}
