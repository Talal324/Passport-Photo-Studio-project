#!/usr/bin/env bash
# Downloads the AI model files (~130 MB) into vendor/bgdata. Needs Node.js.
set -e
T=$(mktemp -d); cd "$T"; npm init -y >/dev/null
npm i @imgly/background-removal-data@1.4.5 >/dev/null
SRC="$T/node_modules/@imgly/background-removal-data/dist"; DST="$OLDPWD/vendor/bgdata"
mkdir -p "$DST"
python3 - "$SRC" "$DST" <<'P'
import json,shutil,sys
s,d=sys.argv[1:]
r=json.load(open(s+'/resources.json'))
keep=['/onnxruntime-web/ort-wasm-simd.wasm','/onnxruntime-web/ort-wasm-simd-threaded.wasm','/models/small','/models/medium']
o={k:r[k] for k in keep}
json.dump(o,open(d+'/resources.json','w'))
for h in {c['hash'] for v in o.values() for c in v['chunks']}: shutil.copy(f'{s}/{h}',f'{d}/{h}')
P
echo "Models ready in vendor/bgdata"
