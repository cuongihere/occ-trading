import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer} from 'node:net';
const app=resolve(process.argv[2]),data=mkdtempSync(join(tmpdir(),'occ-mac-data-'));
assert.equal(process.platform,'darwin');
const {WindowsCredentialVault}=await import(pathToFileURL(join(app,'futures-credential-vault.mjs')));
const vault=new WindowsCredentialVault(join(data,'test-vault'));
try{
 assert.equal(vault.exists(),false);
 const value={apiKey:'fixture-key-only',apiSecret:'fixture-secret-only'};
 vault.save(value);assert.equal(vault.exists(),true);
 assert.deepEqual(vault.load(),value);
 value.apiSecret='updated-fixture-secret';vault.save(value);
 assert.deepEqual(new WindowsCredentialVault(join(data,'test-vault')).load(),value);
 assert.equal(existsSync(join(data,'test-vault')),false);
}finally{vault.delete();}
assert.equal(vault.exists(),false);
const socket=createServer();
await new Promise(r=>socket.listen(0,'127.0.0.1',r));
const port=socket.address().port;
await new Promise(r=>socket.close(r));
const base='http://127.0.0.1:'+port;
const offline=join(app,'offline-smoke.mjs');
writeFileSync(offline,"globalThis.fetch=async()=>{throw Error('Offline fixture')};\n");
writeFileSync(join(data,'keep.txt'),'preserved');
const child=spawn('/bin/bash',[join(app,'START_MACOS.command')],{cwd:app,
 env:{...process.env,DATA_DIR:data,PORT:String(port),OCC_NO_BROWSER:'1',NODE_OPTIONS:'--import='+pathToFileURL(offline).href},
 stdio:['ignore','pipe','pipe']});
let logs='';child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);
const stopped=new Promise(r=>child.once('exit',code=>r(code)));
async function ready(previous){
 for(let i=0;i<120;i++){
  try{const s=await(await fetch(base+'/api/app/status',{signal:AbortSignal.timeout(1000)})).json();
   if(s.app==='occ-futures'&&s.state==='running'&&s.instanceId!==previous)return s;
  }catch{}
  await delay(250);
 }
 throw Error('App failed to start: '+logs);
}
async function control(action,token){
 const r=await fetch(base+'/control/app/'+action,{method:'POST',
 headers:{origin:base,'content-type':'application/json','x-occ-local':'1','x-occ-lifecycle':token},body:'{}'});
 assert.equal(r.status,202);
}
try{
 const first=await ready();
 assert.equal((await fetch(base+'/binance')).status,200);
 await control('restart',first.token);
 const next=await ready(first.instanceId);
 assert.equal(readFileSync(join(data,'keep.txt'),'utf8'),'preserved');
 await control('stop',next.token);
 assert.equal(await Promise.race([stopped,delay(20000).then(()=>{throw Error('Stop timed out');})]),0);
 console.log('macOS Keychain save/load/delete and packaged start/restart/stop passed');
}finally{if(child.exitCode===null)child.kill('SIGTERM');}
