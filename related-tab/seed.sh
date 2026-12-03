#!/usr/bin/env bash
# Seeds a busy bet for the Related tab design check against a local no-Docker run.
# Usage: API_KEY=ank_... WORKSPACE_ID=<uuid> bash seed.sh   (both are printed when pnpm dev:no-docker starts)
set -e
H=(-H "Authorization: Bearer $API_KEY" -H "X-Workspace-Id: $WORKSPACE_ID" -H "Content-Type: application/json")
API=${API_URL:-http://localhost:3000}/api
mk() { curl -s -X POST $API/objects "${H[@]}" -d "$1" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])'; }
st() { curl -s -X PATCH $API/objects/$1 "${H[@]}" -d "{\"status\":\"$2\"}" >/dev/null; }
rel() { curl -s -X POST $API/relationships "${H[@]}" -d "{\"source_type\":\"$1\",\"source_id\":\"$2\",\"target_type\":\"$3\",\"target_id\":\"$4\",\"type\":\"$5\"}" >/dev/null; }
ACTOR=$(curl -s $API/actors "${H[@]}" | python3 -c 'import sys,json;d=json.load(sys.stdin);d=d if isinstance(d,list) else d["actors"];print(d[0]["id"])')
BET=$(mk '{"type":"bet","title":"Mandates","status":"active"}')
child() { id=$(mk "{\"type\":\"task\",\"title\":\"$1\",\"status\":\"todo\"}"); rel bet $BET task $id breaks_into; IFS=',' read -ra a <<< "$2"; for s in "${a[@]}"; do [ -n "$s" ] && st $id $s; done; echo $id; }
child "Wire mandate form" in_progress,in_review,validated,done >/dev/null
child "Mandate API" in_progress,in_review,validated >/dev/null
child "Signing flow" in_progress >/dev/null
child "Old idea" discarded >/dev/null
child "Audit log" "" >/dev/null
BLOCK=$(mk '{"type":"task","title":"Legal review of mandates","status":"todo"}'); st $BLOCK in_progress
curl -s -X PATCH $API/objects/$BLOCK "${H[@]}" -d "{\"driver\":\"$ACTOR\"}" >/dev/null
rel task $BLOCK bet $BET blocks
PARENT=$(mk '{"type":"bet","title":"Payments platform","status":"active"}'); rel bet $PARENT bet $BET breaks_into
INS=$(mk '{"type":"insight","title":"Customers ask for mandates","status":"new"}'); rel insight $INS bet $BET informs; rel bet $BET insight $INS relates_to
FILE=$(curl -s -X POST $API/files "${H[@]}" -d '{"name":"spec.md","content":"# Spec","mime_type":"text/markdown"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
rel bet $BET file $FILE attached; rel bet $BET file $FILE informs
echo "Open: /$WORKSPACE_ID/objects/$BET (Related tab)"
