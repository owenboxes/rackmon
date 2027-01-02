#!/bin/bash
# Builds two versions of the throwaway app, opens the old one from /Applications as a user would, and lets it replace itself.
set -u; here=$(cd "$(dirname "$0")" && pwd); work=$(mktemp -d); out=/tmp/swap; A="/Applications/Swap Test.app"; PB=/usr/libexec/PlistBuddy
sw_vers; uname -m; csrutil status; id -un
build(){ d="$work/$1/Swap Test.app"; mkdir -p "$work/$1"; ditto "$here/../../node_modules/electron/dist/Electron.app" "$d"; mkdir "$d/Contents/Resources/app"; cp "$here/main.cjs" "$here/helper.sh" "$d/Contents/Resources/app/"
 echo "{\"name\":\"swap-test\",\"version\":\"$1\",\"main\":\"main.cjs\"}" > "$d/Contents/Resources/app/package.json"
 $PB -c 'Set CFBundleIdentifier org.agentworld.swaptest' -c "Set CFBundleShortVersionString $1" "$d/Contents/Info.plist"; codesign --force --deep -s - "$d" 2>&1 | tail -1; }
build 1.0.0; build 2.0.0
echo "TCC rows for App Management:"; for db in "/Library/Application Support/com.apple.TCC/TCC.db" "$HOME/Library/Application Support/com.apple.TCC/TCC.db"; do sudo sqlite3 "$db" "select service,client,auth_value from access where service in ('kTCCServiceSystemPolicyAppBundles','kTCCServiceSystemPolicyAllFiles')" 2>&1; done
t0=$(date +%s)
case_run(){ name=$1; rm -rf "$out" "$A"; mkdir -p "$out"; touch "$out/go"; ditto "$work/1.0.0/Swap Test.app" "$A"; ditto -c -k --keepParent "$work/2.0.0/Swap Test.app" "$out/new.zip"
 [ "$name" = quarantined ] && xattr -w com.apple.quarantine "0083;00000000;Safari;" "$out/new.zip"
 [ "$name" = rollback ] && touch "$out/break"
 [ "$name" = corrupt ] && { dd if=/dev/urandom of="$out/new.zip" bs=1024 seek=40000 count=64 conv=notrunc 2>/dev/null; }
 open "$A"; for i in $(seq 1 40); do sleep 1; n=$(grep -c '"step":"started"' "$out/log.jsonl" 2>/dev/null); [ "${n:-0}" -ge 2 ] && break; grep -q '"step":"failed"' "$out/log.jsonl" 2>/dev/null && break; done; sleep 4
 echo "== $name"; cat "$out/log.jsonl"; echo "installed: $($PB -c 'Print CFBundleShortVersionString' "$A/Contents/Info.plist") left: $(ls -d /Applications/.swap-* 2>/dev/null | wc -l | tr -d ' ')"; codesign --verify --deep --strict "$A" && echo "signature ok"; pkill -f "Swap Test" ; rm -rf /Applications/.swap-*; }
for c in plain quarantined rollback corrupt; do case_run $c; done
echo "TCC log:"; log show --last 5m --style compact --predicate 'subsystem == "com.apple.TCC" AND eventMessage CONTAINS "AppBundles"' 2>/dev/null | cut -c1-300 | head -20
echo "seconds $(( $(date +%s)-t0 ))"; rm -rf "$A" "$work" "$out"
