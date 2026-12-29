#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[ "$(uname -m)" = x86_64 ] && [ "$(uname -s)" = Darwin ]
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
bundle="$PWD/dist/OCC-Intel-10.13/OCC.app"
app="$bundle/Contents/Resources/app"
rm -rf "$PWD/dist/OCC-Intel-10.13"
mkdir -p "$app/runtime" "$bundle/Contents/MacOS"
node --input-type=module - "$app" <<'JS'
import {readFileSync,writeFileSync,copyFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
const dest=process.argv[2];
const manifest=readFileSync('BUILD_PORTABLE.ps1','utf8').split('$files = @(')[1].split('\n)')[0];
for(const [,file] of manifest.matchAll(/'([^']+)'/g)){
 if(/\.(ps1|bat|vbs)$/.test(file))continue;
 let data=readFileSync(file);
 if(file.endsWith('.mjs'))data=String(data).replaceAll("'node:sqlite'","'./legacy/sqlite.mjs'");
 if(file.endsWith('.html'))data=String(data).replace('<head>',`<head><script>
if(typeof AbortSignal!=='undefined'&&!AbortSignal.timeout&&typeof AbortController!=='undefined'){
 AbortSignal.timeout=function(ms){var controller=new AbortController();setTimeout(function(){controller.abort()},ms);return controller.signal};
}
if(!Element.prototype.replaceChildren)Element.prototype.replaceChildren=function(){this.textContent='';this.append.apply(this,arguments)};
document.addEventListener('DOMContentLoaded',function(){
 document.querySelectorAll('dialog').forEach(function(d){
  if(typeof d.showModal==='function')return;
  d.style.display='none';
  d.showModal=function(){d.setAttribute('open','');d.style.cssText='display:block;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);margin:0;z-index:99999;max-height:90vh;overflow:auto;box-shadow:0 0 0 100vmax rgba(0,0,0,.7)';};
  d.close=function(){d.removeAttribute('open');d.style.display='none';};
 });
});
if(!Array.prototype.at)Object.defineProperty(Array.prototype,'at',{value:function(i){i=Math.trunc(i)||0;return this[i<0?this.length+i:i]}});
if(!String.prototype.replaceAll)String.prototype.replaceAll=function(a,b){return this.split(a).join(b)};
</script>`);
 writeFileSync(join(dest,file),data);
}
mkdirSync(join(dest,'legacy'));
for(const f of ['preload.cjs','sqlite.mjs'])copyFileSync('legacy/'+f,join(dest,'legacy',f));
let launcher=readFileSync('START_MACOS.command','utf8');
launcher=launcher.replace('export OCC_SUPERVISED=1','export OCC_SUPERVISED=1\nexport NODE_OPTIONS="--require=\\\"$PWD/legacy/preload.cjs\\\""');
writeFileSync(join(dest,'START_MACOS.command'),launcher);
writeFileSync(join(dest,'package.json'),JSON.stringify({private:true,type:'module',dependencies:{'better-sqlite3':'9.6.0','node-fetch':'2.7.0',ws:'8.18.3'}}));
JS
version=v16.20.2
archive="node-$version-darwin-x64.tar.gz"
curl -fL --retry 3 "https://nodejs.org/dist/$version/$archive" -o "$work/$archive"
curl -fL --retry 3 "https://nodejs.org/dist/$version/SHASUMS256.txt" -o "$work/sums"
(cd "$work"; grep "  $archive$" sums > selected; test -s selected; shasum -a 256 -c selected)
tar -xzf "$work/$archive" -C "$work"
cp "$work/node-$version-darwin-x64/bin/node" "$app/runtime/node"
cp "$work/node-$version-darwin-x64/LICENSE" "$app/runtime/LICENSE"
export MACOSX_DEPLOYMENT_TARGET=10.13
export CXXFLAGS="-mmacosx-version-min=10.13"
export LDFLAGS="-mmacosx-version-min=10.13 -Wl,-no_fixup_chains"
# Install with the CI runtime, then compile the addon against bundled Node 16.
(cd "$app"; npm install --ignore-scripts --no-audit --no-fund;
 cd node_modules/better-sqlite3;
 npx --yes node-gyp@10.3.1 rebuild --target=16.20.2 --arch=x64)
clang -fobjc-arc -mmacosx-version-min=10.13 -Wl,-no_fixup_chains -framework Foundation -framework Security legacy/keychain.m -o "$app/runtime/occ-keychain"
clang -fobjc-arc -mmacosx-version-min=10.13 -Wl,-no_fixup_chains -framework Cocoa legacy/launcher.m -o "$bundle/Contents/MacOS/OCC"
cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>OCC</string>
<key>CFBundleIdentifier</key><string>local.occ.futures.legacy</string>
<key>CFBundleName</key><string>OCC</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>10.13</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
chmod 755 "$app/START_MACOS.command" "$app/runtime/node" "$app/runtime/occ-keychain"
"$app/runtime/node" -r "$app/legacy/preload.cjs" -e "require('$app/node_modules/better-sqlite3')(':memory:').close()"
ditto -c -k --keepParent "$bundle" "$PWD/dist/OCC_Intel_HighSierra.zip"
