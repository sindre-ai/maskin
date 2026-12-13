#!/usr/bin/env bash
# One command for a reviewer session (Code Reviewer, or anyone verifying a PR):
# Postgres + SeaweedFS as plain processes (no Docker, no root), dependencies for
# the checked-out ref, a fresh scratch database with every migration applied,
# and optionally the built API on $PORT (default 3000).
#
#   bash scripts/review-stack.sh up [--serve] [--db NAME]
#   bash scripts/review-stack.sh stop
#
# It builds on scripts/bootstrap-local-devstack.sh (see
# docs/pitfalls/sandbox-no-docker.md) and adds what a review needs on top:
#   - a NEW database per run, so a branch's migrations never meet another
#     branch's leftovers, and the migration chain is proven from zero;
#   - a warning (never a fix) when two migration files share a number;
#   - --serve always rebuilds first, so the API never runs a stale dist/ from
#     another ref (docs/pitfalls/stale-dist-uncommitted.md).
#
# After "up", load the environment in any shell with:
#   source "$MASKIN_DEVSTACK_DIR/review-env.sh"     (default ~/.cache/maskin-devstack)
#
# Cold start in an agent sandbox is about 6 minutes (install 2, build 4 with
# --serve, migrate under 15 seconds); a warm re-run is well under a minute.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export MASKIN_DEVSTACK_DIR="${MASKIN_DEVSTACK_DIR:-$HOME/.cache/maskin-devstack}"
API_PORT="${PORT:-3000}"
ENV_OUT="$MASKIN_DEVSTACK_DIR/review-env.sh"
API_PID_FILE="$MASKIN_DEVSTACK_DIR/review-api.pid"
API_LOG="$MASKIN_DEVSTACK_DIR/logs/review-api.log"

say() { echo "review-stack: $*"; }
die() {
	echo "review-stack: $*" >&2
	exit 1
}

usage() {
	sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
	exit "${1:-0}"
}

cmd="${1:-up}"
[ $# -gt 0 ] && shift
SERVE=0
DB_NAME="review_$(date +%s)"
while [ $# -gt 0 ]; do
	case "$1" in
		--serve) SERVE=1 ;;
		--db)
			shift
			DB_NAME="${1:-}"
			;;
		-h | --help) usage 0 ;;
		*) die "unknown argument: $1" ;;
	esac
	shift
done

case "$DB_NAME" in
	'' | *[!a-z0-9_]*) die "--db must be lowercase letters, digits and underscores, got '$DB_NAME'" ;;
esac

stop_stack() {
	if [ -f "$API_PID_FILE" ]; then
		kill "$(cat "$API_PID_FILE")" 2>/dev/null || true
		rm -f "$API_PID_FILE"
		say "API stopped"
	fi
	if [ -f "$MASKIN_DEVSTACK_DIR/env.sh" ]; then
		# shellcheck disable=SC1091
		source "$MASKIN_DEVSTACK_DIR/env.sh"
		pg_ctl -D "$MASKIN_DEVSTACK_DIR/pgdata" stop -m fast >/dev/null 2>&1 && say "Postgres stopped" || true
	fi
	if [ -f "$MASKIN_DEVSTACK_DIR/weed.pid" ]; then
		kill "$(cat "$MASKIN_DEVSTACK_DIR/weed.pid")" 2>/dev/null || true
		rm -f "$MASKIN_DEVSTACK_DIR/weed.pid"
		say "SeaweedFS stopped"
	fi
}

case "$cmd" in
	stop)
		stop_stack
		exit 0
		;;
	up) ;;
	-h | --help | help) usage 0 ;;
	*) die "unknown command '$cmd' (use: up, stop)" ;;
esac

cd "$REPO_ROOT"

# 1. Postgres + SeaweedFS (idempotent; skips whatever is already running).
bash scripts/bootstrap-local-devstack.sh
# shellcheck disable=SC1091
source "$MASKIN_DEVSTACK_DIR/env.sh"

# 2. A fresh database for this run.
PG_PORT_NOW="$(sed -n 's#.*@127.0.0.1:\([0-9]*\)/.*#\1#p' <<<"$DATABASE_URL")"
createdb -h 127.0.0.1 -p "$PG_PORT_NOW" -U postgres "$DB_NAME" ||
	die "could not create database $DB_NAME (already exists? pass --db with another name)"
export DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:${PG_PORT_NOW}/${DB_NAME}"
export INTEGRATION_ENCRYPTION_KEY="${INTEGRATION_ENCRYPTION_KEY:-1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef}"

# 3. Flag, never fix, migration files that share a number. The runner applies
# files by name, so both run (main already has two 0180 files), but the owner of
# the branch should know before it merges.
clashes="$(
	ls packages/db/drizzle/*.sql 2>/dev/null |
		sed -n 's#.*/\([0-9]\{4\}\)_.*#\1#p' | sort | uniq -d
)"
if [ -n "$clashes" ]; then
	for n in $clashes; do
		say "WARNING: migration number $n is used by more than one file (flag it, do not fix it here):"
		ls packages/db/drizzle/"${n}"_*.sql | sed 's#.*/#    #'
	done
fi

# 4. Dependencies for the checked-out ref, then every migration from zero.
say "installing dependencies (frozen lockfile)..."
pnpm install --frozen-lockfile >/dev/null
say "applying migrations to $DB_NAME..."
mkdir -p "$MASKIN_DEVSTACK_DIR/logs"
if ! pnpm db:migrate >"$MASKIN_DEVSTACK_DIR/logs/review-migrate.log" 2>&1; then
	tail -n 30 "$MASKIN_DEVSTACK_DIR/logs/review-migrate.log" >&2
	die "migrations FAILED on a fresh database (full log: $MASKIN_DEVSTACK_DIR/logs/review-migrate.log)"
fi
last_migration="$(grep -o 'Running migration: [^ ]*' "$MASKIN_DEVSTACK_DIR/logs/review-migrate.log" | tail -1 | sed 's/Running migration: //')"
say "migrations applied from zero, last one: ${last_migration:-none}"

# 5. Environment file for later shells.
{
	cat "$MASKIN_DEVSTACK_DIR/env.sh"
	echo "export DATABASE_URL=\"$DATABASE_URL\""
	echo "export INTEGRATION_ENCRYPTION_KEY=\"$INTEGRATION_ENCRYPTION_KEY\""
	echo "export REVIEW_DB=\"$DB_NAME\""
} >"$ENV_OUT"

# 6. Optionally the built API. Always rebuilt: dist/ may belong to another ref.
if [ "$SERVE" = 1 ]; then
	if [ -f "$API_PID_FILE" ] && kill -0 "$(cat "$API_PID_FILE")" 2>/dev/null; then
		kill "$(cat "$API_PID_FILE")" 2>/dev/null || true
		sleep 1
	fi
	# A leftover server on the port would answer /api/health with another ref's code.
	if (exec 3<>"/dev/tcp/127.0.0.1/${API_PORT}") 2>/dev/null; then
		die "port ${API_PORT} is already in use by something else; set PORT=<free port> or stop that process"
	fi
	say "building (turbo reuses its cache when nothing changed)..."
	pnpm build >"$MASKIN_DEVSTACK_DIR/logs/review-build.log" 2>&1 ||
		{
			tail -n 30 "$MASKIN_DEVSTACK_DIR/logs/review-build.log" >&2
			die "build FAILED (full log: $MASKIN_DEVSTACK_DIR/logs/review-build.log)"
		}
	PORT="$API_PORT" nohup node apps/dev/dist/index.js >"$API_LOG" 2>&1 &
	echo $! >"$API_PID_FILE"
	disown
	for _ in $(seq 1 60); do
		curl -sf "http://127.0.0.1:${API_PORT}/api/health" >/dev/null 2>&1 && break
		kill -0 "$(cat "$API_PID_FILE")" 2>/dev/null || die "API exited early, see $API_LOG"
		sleep 1
	done
	curl -sf "http://127.0.0.1:${API_PORT}/api/health" >/dev/null 2>&1 ||
		die "API did not answer /api/health within 60s, see $API_LOG"
	say "API up: http://127.0.0.1:${API_PORT} (log: $API_LOG)"
fi

say "ready. Database: $DB_NAME. Load the environment: source $ENV_OUT"
say "when done: bash scripts/review-stack.sh stop"
