#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[ "$(uname -s)" = Darwin ] || { echo "Build requires macOS"; exit 1; }
case "$(uname -m)" in arm64) arch=arm64 ;; x86_64) arch=x64 ;; *) exit 1 ;; esac
version=v24.22.2
name="OCC_Portable_macOS_$arch"
stage="$PWD/dist/$name"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$stage/runtime"
# Use the Windows release manifest as the shared list of application resources.
node --input-type=module - "$stage" <<'JS'
import {readFileSync,copyFileSync} from 'node:fs';
import {join} from 'node:path';
const manifest=readFileSync('BUILD_PORTABLE.ps1','utf8').split('$files = @(')[1].split('\n)')[0];
for(const [,file] of manifest.matchAll(/'([^']+)'/g)){
 if(/\.(ps1|bat|vbs)$/.test(file))continue;
 copyFileSync(file,join(process.argv[2],file));
}
for(const file of ['START_MACOS.command','MACOS_README.md'])copyFileSync(file,join(process.argv[2],file));
JS
archive="node-$version-darwin-$arch.tar.gz"
curl --fail --location --retry 3 "https://nodejs.org/dist/$version/$archive" -o "$work/$archive"
curl --fail --location --retry 3 "https://nodejs.org/dist/$version/SHASUMS256.txt" -o "$work/SHASUMS256.txt"
(cd "$work"; grep "  $archive$" SHASUMS256.txt > selected.sha256; test -s selected.sha256; shasum -a 256 -c selected.sha256)
tar -xzf "$work/$archive" -C "$work"
cp "$work/node-$version-darwin-$arch/bin/node" "$stage/runtime/node"
cp "$work/node-$version-darwin-$arch/LICENSE" "$stage/runtime/LICENSE"
swiftc -O macos-keychain.swift -o "$stage/runtime/occ-keychain"
chmod 755 "$stage/START_MACOS.command" "$stage/runtime/node" "$stage/runtime/occ-keychain"
"$stage/runtime/node" --version
ditto -c -k --keepParent "$stage" "$PWD/dist/$name.zip"
