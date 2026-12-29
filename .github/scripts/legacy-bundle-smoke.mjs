import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
const app=resolve(process.argv[2]),root=join(app,'Contents/Resources/app');
for(const binary of ['Contents/MacOS/OCC','Contents/Resources/app/runtime/node','Contents/Resources/app/runtime/occ-keychain','Contents/Resources/app/node_modules/better-sqlite3/build/Release/better_sqlite3.node']){
 const loads=execFileSync('/usr/bin/otool',['-l',join(app,binary)],{encoding:'utf8'});
 assert.doesNotMatch(loads,/LC_DYLD_CHAINED_FIXUPS/);
 const versions=[...loads.matchAll(/(?:minos|version)\s+(\d+)\.(\d+)/g)].map(m=>[+m[1],+m[2]]);
 // Dylib version numbers are unrelated to the OS deployment target.
 const os=[...loads.matchAll(/(?:cmd LC_VERSION_MIN_MACOSX[\s\S]*?version|cmd LC_BUILD_VERSION[\s\S]*?minos)\s+(\d+)\.(\d+)/g)];
 assert.ok(os.length,binary+' missing deployment target');
 for(const v of os)assert.ok(+v[1]<10||(+v[1]===10&&+v[2]<=13),binary+' requires a newer OS');
}
const data=mkdtempSync(join(tmpdir(),'occ-bundle-')),base='http://127.0.0.1:19473';
execFileSync(join(app,'Contents/MacOS/OCC'),[],{env:{...process.env,DATA_DIR:data,PORT:'19473',OCC_NO_BROWSER:'1'}});
let status;
for(let i=0;i<120;i++){
 try{status=await(await fetch(base+'/api/app/status')).json();if(status.app==='occ-futures')break;}catch{}
 await delay(250);
}
assert.equal(status?.app,'occ-futures','Native app launcher failed');
// Run the actual dashboard handlers with legacy browser globals, against OCC.app.
const {runInNewContext}=await import('node:vm');
const html=await (await fetch(base+'/binance')).text();
assert.ok(html.includes('coinContinuationEnabled'));
const controls=html.split('<script id="serverLifecycleControls">')[1].split('</script>')[0];
const nodes=new Map();
const by=id=>{
 if(!nodes.has(id))nodes.set(id,{addEventListener(){},style:{},setAttribute(){},removeAttribute(){}});
 return nodes.get(id);
};
let reload=false,closed=false;
const context={document:{getElementById:by,querySelectorAll:()=>[by('serverDialog')],addEventListener:(_,cb)=>cb()},
 window:{confirm:()=>true,location:{reload:()=>{reload=true}},close(){closed=true;this.closed=true}},
 Element:class {},setTimeout,clearTimeout,fetch:(url,opts)=>fetch(base+url,{...opts,headers:{...opts.headers,origin:base}})};
runInNewContext(html.split('<head><script>')[1].split('</script>')[0],context);
runInNewContext(controls,context);
by('openServerControls').onclick();
assert.match(by('serverDialog').style.cssText,/display:block/);
await by('serverRestart').onclick();
assert.ok(reload,by('serverProgress').textContent);
const next=await (await fetch(base+'/api/app/status')).json();
assert.notEqual(next.instanceId,status.instanceId);
runInNewContext(controls,context);
await by('serverStop').onclick();
assert.ok(closed,by('serverProgress').textContent);
await assert.rejects(fetch(base+'/api/app/status'));
console.log('Packaged dashboard restart and stop passed against native OCC.app');
