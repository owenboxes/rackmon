#!/bin/sh
# pid, installed app, new app, staging folder, log folder
pid=$1 app=$2 new=$3 stage=$4 out=$5
i=0; while kill -0 "$pid" 2>/dev/null; do i=$((i+1)); [ $i -gt 150 ] && exit 1; sleep 0.2; done
if ! err=$(mv "$app" "$stage/old.app" 2>&1); then echo "{\"step\":\"move-old-failed\",\"error\":\"$err\"}" >> "$out/log.jsonl"; open "$app"; exit 1; fi
if [ -f "$out/break" ] || ! err=$(mv "$new" "$app" 2>&1); then mv "$stage/old.app" "$app"; echo "{\"step\":\"rolled-back\"}" >> "$out/log.jsonl"; rm "$out/go"; open "$app"; exit 1; fi
echo '{"step":"swapped"}' >> "$out/log.jsonl"
open "$app" && sleep 2 && rm -rf "$stage"
