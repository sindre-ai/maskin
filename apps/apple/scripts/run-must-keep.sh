#!/usr/bin/env bash
# Runs the must-keep UI tests (docs/must-keep-features.md) against the offline demo server.
# Starts the demo server on a free port, runs MustKeepTests on an iOS simulator, stops the server.
# A row that fails gets one more run on a fresh demo server; the run is red only if a row fails twice.
#
#   apps/apple/scripts/run-must-keep.sh                      # all rows (MustKeepTests and MustKeepMoreTests)
#   apps/apple/scripts/run-must-keep.sh MustKeepTests/testMK04_ThreadWithRepliesOpens
#
# Env: DEST (simulator, default 'platform=iOS Simulator,name=iPhone 17'),
#      DERIVED (derived data dir, default a private temp dir; set one per agent to avoid clashes),
#      MUSTKEEP_DUMP_DIR (where a failing step leaves a screenshot + element tree).
set -euo pipefail
cd "$(dirname "$0")/.."

if [ $# -gt 0 ]; then
	only=(-only-testing:"MaskinUITests/$1")
else
	only=(-only-testing:MaskinUITests/MustKeepTests -only-testing:MaskinUITests/MustKeepMoreTests)
fi
dest="${DEST:-platform=iOS Simulator,name=iPhone 17}"
derived="${DERIVED:-$(mktemp -d)/dd}"
dump="${MUSTKEEP_DUMP_DIR:-$(mktemp -d)}"
mkdir -p "$dump"

[ -d Maskin.xcodeproj ] || xcodegen generate

port=$(node -e "const s=require('net').createServer().listen(0,()=>{console.log(s.address().port);s.close()})")
server=""
start_server() {
	PORT="$port" node scripts/demo-server/server.mjs >/dev/null 2>&1 &
	server=$!
	for _ in $(seq 1 30); do curl -sf "http://localhost:$port/api/health" >/dev/null && break; sleep 0.5; done
}
stop_server() {
	if [ -n "$server" ]; then
		kill "$server" 2>/dev/null || true
		wait "$server" 2>/dev/null || true
	fi
	server=""
}
trap stop_server EXIT
start_server

echo "demo server on :$port, failure evidence in $dump"
log="$(mktemp)"
# CODE_SIGNING_ALLOWED=NO: a plain simulator build fails signing the Computer resources bundle.
run_tests() {
	TEST_RUNNER_MUSTKEEP_DUMP_DIR="$dump" xcodebuild test -project Maskin.xcodeproj -scheme Maskin \
		-destination "$dest" -derivedDataPath "$derived" CODE_SIGNING_ALLOWED=NO \
		MASKIN_API_BASE_URL="http://localhost:$port" "$@" 2>&1 | tee "$log"
	return "${PIPESTATUS[0]}"
}

status=0
run_tests "${only[@]}" || status=$?
[ "$status" -eq 0 ] && exit 0

# The hosted Mac runners are slow, and a row sometimes fails for the runner, not the app: the app does not launch in
# time, or a wait runs out after a server round trip. Which row fails changes from run to run. So rows that failed get
# ONE more run, on a fresh demo server (rows leave state on it: a picked card, a posted comment), and the job is red
# only when a row fails twice. A build failure, or many failing rows, is not a slow runner: no retry then.
failed=()
while IFS= read -r row; do failed+=("$row"); done < <(
	grep -oE "^Test Case '-\[MaskinUITests\.[A-Za-z0-9]+ test[A-Za-z0-9_]+\]' failed" "$log" |
		sed -E "s/^Test Case '-\[MaskinUITests\.([A-Za-z0-9]+) (test[A-Za-z0-9_]+)\]' failed/\1\/\2/" | sort -u
)
max_retry=4
if [ "${#failed[@]}" -eq 0 ] || [ "${#failed[@]}" -gt "$max_retry" ]; then
	echo "RETRY: not retrying (${#failed[@]} failed rows found, retry is for 1 to $max_retry)."
	exit "$status"
fi
echo "RETRY: ${#failed[@]} row(s) failed, running them once more on a fresh demo server: ${failed[*]}"
stop_server
start_server
retry=()
for row in "${failed[@]}"; do retry+=(-only-testing:"MaskinUITests/$row"); done
run_tests "${retry[@]}"
