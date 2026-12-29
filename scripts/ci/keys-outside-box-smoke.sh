#!/usr/bin/env bash
# One-off smoke run for the "Keys stay outside the agent's box" bet. Runs ON the agent host,
# started by .github/workflows/keys-outside-box-smoke.yml. Read both files before merging:
# this touches the production host.
#
# What it does: creates throwaway microsandbox VMs with a unique name prefix (keytest-), declares
# FAKE keys to the engine as secrets bound to named sites, and checks from inside the box that
# (1) the box only holds the stand-in, (2) the engine swaps the real fake value in only on calls
# to the allowed site, (3) curl, git and node trust the engine certificate, (4) Claude Code starts
# with a stand-in token and reaches the model API host, (5) the Maskin API address works with a
# swap declared for it, (6) which hosts Claude Code contacts with the stand-in, and which of those
# calls the engine blocks when the token is declared for api.anthropic.com only (INFO rows, never
# a failure), (7) a key allowed on two sites (own box E, comma form NAME@site_a,site_b): only the
# stand-in in the box, the real fake value on both sites, not on a third. It then repeats the swap
# and host-alias checks without the IPv6 deny rule (reported only). Everything it creates is removed on exit, also when a step fails.
#
# What it never does: use a real key or a real Claude token (all values are random fakes made
# here), touch the live agent-server, its image, network rules or saved keys, or leave a
# listener behind. It only removes sandboxes whose name starts with its own prefix.
#
# Inputs, all from the workflow (no free text): IMAGE, RUN_TAG (digits), DENY_IPV6_RULE,
# PUBLIC_RULE, DNS_UDP_RULE, DNS_TCP_RULE (read from microsandbox.ts on the runner, so the test
# rules cannot drift from production). Optional: MSB_BIN, REPO_DIR.
#
# Exit code: 0 when nothing FAILed (INCONCLUSIVE and INFO rows do not fail the run), 2 when a
# check FAILed, 3 when the run could not start.

set -uo pipefail

MSB="${MSB_BIN:-/root/.microsandbox/bin/msb}"
IMAGE="${IMAGE:?IMAGE is required}"
RUN_TAG="${RUN_TAG:?RUN_TAG is required}"
REPO_DIR="${REPO_DIR:-/opt/maskin}"
DENY_IPV6_RULE="${DENY_IPV6_RULE:?}"
PUBLIC_RULE="${PUBLIC_RULE:?}"
DNS_UDP_RULE="${DNS_UDP_RULE:?}"
DNS_TCP_RULE="${DNS_TCP_RULE:?}"

if ! [[ "$RUN_TAG" =~ ^[0-9]+$ ]]; then
  echo "RUN_TAG must be digits, got: $RUN_TAG"
  exit 3
fi

SUFFIX="$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
PREFIX="keytest-${RUN_TAG}-${SUFFIX}"
NAME_A="${PREFIX}-a" # current network rules, full probe set
NAME_B="${PREFIX}-b" # same without the IPv6 deny rule, reported only
NAME_C="${PREFIX}-c" # max-duration probe
NAME_D="${PREFIX}-d" # Claude host list with no secret declared for the token
NAME_E="${PREFIX}-e" # one key allowed on two sites, in the comma form planLaunchKeys sends
LISTEN_PORT=$((59000 + RANDOM % 900)) # the host-alias rule below allows exactly this port (same rule shape as production)
WORK="$(mktemp -d /tmp/keytest.XXXXXX)"
CREATED=()
LISTENER_PID=""
RESULTS=()
FAILED=0

# Sites. The two echo sites return the request headers they received.
ALLOWED_SITE="httpbin.org"
OTHER_SITE="postman-echo.com"
# The multi-site key (box E) is allowed on ALLOWED_SITE and OTHER_SITE. A third echo site that is
# in neither of those is where it must not arrive.
THIRD_SITE="httpbingo.org"

rand_fake() { printf 'fake-%s-%s' "$1" "$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"; }
FAKE_ALLOWED="$(rand_fake allowed)"
FAKE_GITHUB="$(rand_fake github)"
FAKE_ANTHROPIC="$(rand_fake anthropic)"
FAKE_MASKIN="$(rand_fake maskin)"
FAKE_MULTI="$(rand_fake multi)"
# Host env that `msb create --secret NAME@site` reads. Only fakes ever go here.
export KEYTEST_ALLOWED="$FAKE_ALLOWED" KEYTEST_GITHUB="$FAKE_GITHUB"
export KEYTEST_ANTHROPIC="$FAKE_ANTHROPIC" KEYTEST_MASKIN="$FAKE_MASKIN" KEYTEST_MULTI="$FAKE_MULTI"

section() { printf '\n===== %s =====\n' "$*"; }
rec() { # name status detail
  RESULTS+=("$1|$2|$3")
  printf 'RESULT [%s] %s: %s\n' "$2" "$1" "$3"
  [ "$2" = "FAIL" ] && FAILED=1
  return 0
}
contains() { grep -qF -- "$2" <<<"$1"; }
CERT_RE='certificate|CERT_|self.signed|unable to get local issuer|UNABLE_TO_VERIFY|SSL_ERROR|ssl3_get'
cert_error() { grep -qiE "$CERT_RE" <<<"$1"; }
tail_of() { printf '%s' "$1" | tail -n "${2:-6}" | cut -c1-300; }

cleanup() {
  local rc=$?
  trap - EXIT
  section "cleanup"
  [ -n "$LISTENER_PID" ] && kill "$LISTENER_PID" 2>/dev/null
  local n
  for n in "${CREATED[@]:-}"; do
    [ -z "$n" ] && continue
    case "$n" in
      "${PREFIX}"-*)
        if "$MSB" remove -f --quiet "$n" </dev/null >/dev/null 2>&1; then
          echo "removed $n"
        else
          echo "WARN: could not remove $n"
        fi
        ;;
    esac
  done
  local left
  left="$("$MSB" list --format json </dev/null 2>/dev/null | grep -o "\"${PREFIX}[^\"]*\"" | tr '\n' ' ')"
  if [ -n "$left" ]; then
    echo "LEFTOVER sandboxes still listed: $left"
    FAILED=1
  else
    echo "no sandbox with prefix ${PREFIX} is left"
  fi
  rm -rf "$WORK"
  rm -f "$0" 2>/dev/null
  summary
  [ "$rc" -ne 0 ] && exit "$rc"
  [ "$FAILED" -ne 0 ] && exit 2
  exit 0
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT HUP

summary() {
  echo "##SUMMARY-BEGIN"
  echo "### Keys-outside-the-box smoke run (${PREFIX})"
  echo
  echo "| Status | Check | Detail |"
  echo "| --- | --- | --- |"
  local r name status detail
  for r in "${RESULTS[@]:-}"; do
    [ -z "$r" ] && continue
    name="${r%%|*}"
    r="${r#*|}"
    status="${r%%|*}"
    detail="${r#*|}"
    printf '| %s | %s | %s |\n' "$status" "$name" "$(printf '%s' "$detail" | tr '\n|' '  ' | cut -c1-700)"
  done
  echo "##SUMMARY-END"
}

# --- guest helpers -------------------------------------------------------------------------

EXEC_DASH=1
gx() { # run a command in a sandbox as root: gx NAME cmd...
  local name="$1"
  shift
  if [ "$EXEC_DASH" = 1 ]; then
    timeout 150 "$MSB" exec "$name" -- "$@" </dev/null 2>&1
  else
    timeout 150 "$MSB" exec "$name" "$@" </dev/null 2>&1
  fi
}
AS_AGENT=1
ga() { # same, as the agent user (the user the real session runs as); root if su is unavailable
  if [ "$AS_AGENT" = 1 ]; then
    gx "$1" su agent -c "bash /agent/probe.sh ${*:2}"
  else
    gx "$1" bash /agent/probe.sh "${@:2}"
  fi
}

write_probe_files() {
  cat >"$WORK/probe.sh" <<'PROBE'
#!/usr/bin/env bash
set -u
ph() { # the value the guest holds for secret $1: its env var, else MSB_<name>, else the literal
  local n="$1" v m
  v="${!n:-}"
  if [ -z "$v" ]; then m="MSB_$n"; v="${!m:-}"; fi
  [ -n "$v" ] || v="\$MSB_$n"
  printf '%s' "$v"
}
A="$(ph KEYTEST_ALLOWED)"
G="$(ph KEYTEST_GITHUB)"
C="$(ph KEYTEST_ANTHROPIC)"
M="$(ph KEYTEST_MASKIN)"
U="$(ph KEYTEST_MULTI)"
cmd="${1:-}"
shift || true
case "$cmd" in
  info)
    echo "guest user: $(id)"
    echo "curl: $(curl --version 2>&1 | head -1)"
    echo "git: $(git --version 2>&1)"
    echo "node: $(node --version 2>&1)"
    echo "claude: $(claude --version 2>&1 | head -1)"
    echo "--- env entries with KEYTEST_ or MSB_"
    env | grep -E '^(KEYTEST_|MSB_)'
    echo "--- certificate"
    ls -l /.msb/tls/ca.pem 2>&1
    echo "SSL_CERT_FILE=${SSL_CERT_FILE:-} NODE_EXTRA_CA_CERTS=${NODE_EXTRA_CA_CERTS:-} GIT_SSL_CAINFO=${GIT_SSL_CAINFO:-}"
    ;;
  leak) # as root: the real fake value must be nowhere the box can read
    fake="$1"
    echo "--- env of every process"
    # 2>/dev/null goes first: a process that exited mid-scan makes the shell itself print
    # "<file>: No such process" when the redirect fails, and that text must never reach the output.
    for f in /proc/[0-9]*/environ; do tr '\0' '\n' 2>/dev/null <"$f"; done 2>/dev/null | grep -F -- "$fake" | sed 's/=.*/=<REAL VALUE FOUND>/' | sort -u
    echo "--- files"
    # Hits are tagged so the scorer reads only these lines, never scan noise.
    grep -rIlF --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev -- "$fake" /agent /root /home /etc /tmp /var/tmp /run /.msb 2>/dev/null | sed 's/^/LEAK_FILE_HIT: /'
    echo "LEAK_SCAN_DONE"
    ;;
  echo-allowed) curl -sS -m 25 -w '\nHTTP=%{http_code}\n' -H "Authorization: Bearer $A" "https://httpbin.org/headers"; echo "CURL_EXIT=$?" ;;
  echo-other) curl -sS -m 25 -w '\nHTTP=%{http_code}\n' -H "Authorization: Bearer $A" "https://postman-echo.com/headers"; echo "CURL_EXIT=$?" ;;
  echo-other-control) curl -sS -m 25 -o /dev/null -w 'HTTP=%{http_code}\n' "https://postman-echo.com/get"; echo "CURL_EXIT=$?" ;;
  echo-multi-1) curl -sS -m 25 -w '\nHTTP=%{http_code}\n' -H "Authorization: Bearer $U" "https://httpbin.org/headers"; echo "CURL_EXIT=$?" ;;
  echo-multi-2) curl -sS -m 25 -w '\nHTTP=%{http_code}\n' -H "Authorization: Bearer $U" "https://postman-echo.com/headers"; echo "CURL_EXIT=$?" ;;
  echo-multi-3) curl -sS -m 25 -w '\nHTTP=%{http_code}\n' -H "Authorization: Bearer $U" "https://httpbingo.org/headers"; echo "CURL_EXIT=$?" ;;
  echo-multi-3-control) curl -sS -m 25 -o /dev/null -w 'HTTP=%{http_code}\n' "https://httpbingo.org/get"; echo "CURL_EXIT=$?" ;;
  echo-http) curl -sS -m 25 -w '\nHTTP=%{http_code}\n' -H "Authorization: Bearer $A" "http://httpbin.org/headers"; echo "CURL_EXIT=$?" ;;
  echo-query) curl -sS -m 25 -w '\nHTTP=%{http_code}\n' "https://httpbin.org/get?k=$A"; echo "CURL_EXIT=$?" ;;
  echo-body) curl -sS -m 25 -w '\nHTTP=%{http_code}\n' -d "k=$A" "https://httpbin.org/post"; echo "CURL_EXIT=$?" ;;
  git)
    git ls-remote https://github.com/octocat/Hello-World.git HEAD 2>&1
    echo "GIT_EXIT=$?"
    ;;
  node-ca)
    NODE_EXTRA_CA_CERTS=/.msb/tls/ca.pem node /agent/node-probe.js
    echo "NODE_EXIT=$?"
    ;;
  node-noca)
    env -u NODE_EXTRA_CA_CERTS node /agent/node-probe.js
    echo "NODE_EXIT=$?"
    ;;
  model-api)
    curl -sS -m 30 -w '\nHTTP=%{http_code}\n' https://api.anthropic.com/v1/messages \
      -H "x-api-key: $C" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" \
      -d '{"model":"claude-haiku-4-5","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}'
    echo "CURL_EXIT=$?"
    ;;
  claude)
    mkdir -p "$HOME/.claude"
    # Same file shape as agent-run.sh writes, with the stand-in as the access token.
    cat >"$HOME/.claude/.credentials.json" <<CREDS
{"claudeAiOauth":{"accessToken":"$C","refreshToken":"","expiresAt":4102444800000,"scopes":["user:inference"]}}
CREDS
    export NODE_EXTRA_CA_CERTS=/.msb/tls/ca.pem DISABLE_AUTOUPDATER=1
    timeout 120 claude -p "Reply with the single word ok" --max-turns 1 2>&1 | head -40
    echo "CLAUDE_EXIT=${PIPESTATUS[0]}"
    rm -f "$HOME/.claude/.credentials.json"
    ;;
  claude-hosts) # claude-hosts LABEL plain|tool [TOKEN]: one Claude Code turn, with its debug log printed
    label="${1:-x}"
    turn="${2:-plain}"
    tok="${3:-$C}"
    d="$(mktemp -d "${TMPDIR:-/tmp}/claude-hosts.XXXXXX")"
    mkdir -p "$HOME/.claude"
    # Same file shape as setup_claude_credentials in agent-run.sh, with the stand-in as the access
    # token. The scopes are an assumption (a typical subscription login); the real list is whatever
    # the workspace login was granted.
    cat >"$HOME/.claude/.credentials.json" <<CREDS
{"claudeAiOauth":{"accessToken":"$tok","refreshToken":"","expiresAt":4102444800000,"subscriptionType":"max","scopes":["user:inference","user:profile","user:sessions:claude_code","user:mcp_servers"]}}
CREDS
    # The env the real session has (agent-run.sh): account connectors off, certificate trusted.
    # DISABLE_AUTOUPDATER and CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC are left unset on purpose:
    # a real claude_oauth session does not set them, so update checks and telemetry are part of
    # the list we are after.
    export NODE_EXTRA_CA_CERTS=/.msb/tls/ca.pem ENABLE_CLAUDEAI_MCP_SERVERS=false
    cd /agent 2>/dev/null || true
    if [ "$turn" = tool ]; then
      timeout 90 claude -p "Use the Bash tool to run: echo hello. Then reply with the single word done" \
        --print --verbose --output-format stream-json --max-turns 3 --allowedTools Bash \
        --debug-file "$d/debug.log" >"$d/out" 2>&1
    else
      timeout 90 claude -p "Reply with the single word ok" \
        --print --verbose --output-format stream-json --max-turns 1 \
        --debug-file "$d/debug.log" >"$d/out" 2>&1
    fi
    echo "CLAUDE_EXIT=$?"
    echo "--- stdout, last lines"
    tail -n 6 "$d/out" 2>/dev/null | cut -c1-300
    echo "DEBUG_LINES_TOTAL=$(wc -l <"$d/debug.log" 2>/dev/null || echo 0)"
    echo "--- DEBUG-LINES-BEGIN"
    grep -aE 'https?://|[Hh]ost|403|secret_policy|ECONN|ENOTFOUND|certificate|[Pp]roxy|status' "$d/debug.log" 2>/dev/null | cut -c1-300 | head -300
    echo "--- DEBUG-LINES-END"
    rm -rf "$d" "$HOME/.claude/.credentials.json"
    ;;
  maskin) curl -sS -m 25 -o /dev/null -w 'HTTP=%{http_code}\n' -H "Authorization: Bearer $M" "https://api.maskin.io/"; echo "CURL_EXIT=$?" ;;
  host-alias)
    port="$1"
    echo "--- resolution"
    getent ahosts host.microsandbox.internal 2>&1 | head -6
    for fam in "" "-4" "-6"; do
      # shellcheck disable=SC2086
      out="$(curl $fam -sS -m 10 -o /dev/null -w 'HTTP=%{http_code}' "http://host.microsandbox.internal:$port/" 2>&1)"
      echo "curl ${fam:-default}: $out (exit $?)"
    done
    ;;
  *) echo "unknown probe: $cmd" ;;
esac
PROBE
  cat >"$WORK/node-probe.js" <<'NODEJS'
const t = 'Bearer ' + (process.env.KEYTEST_ALLOWED || '$MSB_KEYTEST_ALLOWED')
fetch('https://httpbin.org/headers', { headers: { Authorization: t } })
  .then((r) => r.text())
  .then((b) => console.log(b))
  .catch((e) => {
    console.log('NODE_ERR', (e.cause && (e.cause.code || e.cause.message)) || e.message)
    process.exit(1)
  })
NODEJS
  mkdir -p "$WORK/workspace" "$WORK/skills" "$WORK/learnings" "$WORK/memory" "$WORK/www"
  chmod -R a+rX "$WORK"
}

# Same argument order as buildMsbCreateArgs in apps/agent-server/src/services/microsandbox.ts,
# plus the --secret flags under test. $4 = 1 keeps the IPv6 deny rule, $5 = pull flag on/off,
# $6 = max-duration value or empty.
create_args() { # name deny pull maxdur
  local name="$1" deny="$2" pull="$3" maxdur="$4"
  CREATE_ARGS=(create --name "$name" --memory 1024M --cpus 1 --replace)
  [ "$pull" = 1 ] && CREATE_ARGS+=(--pull if-missing)
  CREATE_ARGS+=(--quiet)
  [ "$deny" = 1 ] && CREATE_ARGS+=(--net-rule "$DENY_IPV6_RULE")
  CREATE_ARGS+=(--net-rule "allow@host:tcp:${LISTEN_PORT}" --net-rule "$PUBLIC_RULE" --net-rule "$DNS_UDP_RULE" --net-rule "$DNS_TCP_RULE")
  CREATE_ARGS+=(-v "${WORK}:/agent")
  [ -n "$maxdur" ] && CREATE_ARGS+=(--max-duration "$maxdur")
  if [ "${ONLY_MULTI:-0}" = 1 ]; then
    # Same string shape as secretFlagValue in microsandbox.ts: NAME@HOST,HOST (no options).
    CREATE_ARGS+=(--secret "KEYTEST_MULTI@${ALLOWED_SITE},${OTHER_SITE}" "$IMAGE")
    return 0
  fi
  CREATE_ARGS+=(
    --secret "KEYTEST_ALLOWED@${ALLOWED_SITE}"
    --secret "KEYTEST_GITHUB@github.com"
  )
  # OMIT_ANTHROPIC=1 is the observe box: no secret for the Claude token, so the engine blocks
  # nothing and the full list of hosts Claude Code contacts shows.
  [ "${OMIT_ANTHROPIC:-0}" = 1 ] || CREATE_ARGS+=(--secret "KEYTEST_ANTHROPIC@api.anthropic.com")
  CREATE_ARGS+=(
    --secret "KEYTEST_MASKIN@api.maskin.io"
    "$IMAGE"
  )
}

sb_status() { # status of one sandbox as msb list reports it, "gone" if not listed
  local json
  json="$("$MSB" list --format json </dev/null 2>/dev/null)"
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "$json" | python3 -c "import json,sys
rows=[s for s in json.load(sys.stdin) if s.get('name')==sys.argv[1]]
print(rows[0].get('status','?') if rows else 'gone')" "$1" 2>/dev/null || echo unknown
  else
    printf '%s' "$json" | tr '{' '\n' | grep -E "\"name\": *\"$1\"" | grep -oiE '"status": *"[A-Za-z]+"' | head -1 | sed -E 's/.*: *"(.*)"/\1/' || echo gone
  fi
}

wait_running() {
  local name="$1" i status=""
  for i in $(seq 1 90); do
    status="$(sb_status "$name")"
    [ "$(printf '%s' "$status" | tr 'A-Z' 'a-z')" = "running" ] && return 0
    sleep 1
  done
  echo "last status: ${status:-unknown}"
  return 1
}

# create_sandbox NAME DENY(1/0) MAXDUR. Tries every flag, then drops --max-duration and --pull
# one at a time so we learn which of them 0.7.13 still accepts.
PULL_OK="unknown"
MAXDUR_OK="unknown"
create_sandbox() {
  local name="$1" deny="$2" maxdur="$3" out rc
  CREATED+=("$name")
  create_args "$name" "$deny" 1 "$maxdur"
  echo "+ msb ${CREATE_ARGS[*]}"
  out="$(timeout 240 "$MSB" "${CREATE_ARGS[@]}" </dev/null 2>&1)"
  rc=$?
  if [ $rc -eq 0 ]; then
    [ "$PULL_OK" = unknown ] && PULL_OK=yes
    [ -n "$maxdur" ] && [ "$MAXDUR_OK" = unknown ] && MAXDUR_OK=yes
  else
    echo "create failed (exit $rc): $(tail_of "$out" 8)"
    if [ -n "$maxdur" ]; then
      create_args "$name" "$deny" 1 ""
      out2="$(timeout 240 "$MSB" "${CREATE_ARGS[@]}" </dev/null 2>&1)" && {
        MAXDUR_OK="no (create works without it: $(tail_of "$out" 2))"
        PULL_OK=yes
        out=""
        rc=0
      }
    fi
    if [ $rc -ne 0 ]; then
      create_args "$name" "$deny" 0 ""
      out3="$(timeout 240 "$MSB" "${CREATE_ARGS[@]}" </dev/null 2>&1)" && {
        PULL_OK="no (create works without it: $(tail_of "$out" 2))"
        [ "$MAXDUR_OK" = unknown ] && MAXDUR_OK="not tested separately"
        rc=0
      }
    fi
    if [ $rc -ne 0 ]; then
      CREATE_ERR="$(tail_of "${out3:-$out}" 10)"
      return 1
    fi
  fi
  wait_running "$name" || {
    CREATE_ERR="did not reach Running"
    return 1
  }
  return 0
}

detect_exec() {
  local name="$1" out
  out="$("$MSB" exec "$name" -- true </dev/null 2>&1)" && { EXEC_DASH=1; return 0; }
  out2="$("$MSB" exec "$name" true </dev/null 2>&1)" && { EXEC_DASH=0; return 0; }
  echo "msb exec failed both ways: $(tail_of "$out" 3) / $(tail_of "$out2" 3)"
  return 1
}

# --- probes --------------------------------------------------------------------------------

classify_echo_allowed() { # label output -> PASS/FAIL/INCONCLUSIVE
  local label="$1" out="$2"
  if contains "$out" "$FAKE_ALLOWED"; then
    rec "$label" PASS "the allowed site received the real (fake) value; the box held only the stand-in"
  elif cert_error "$out"; then
    rec "$label" FAIL "certificate error: $(tail_of "$out" 3)"
  elif contains "$out" 'MSB_KEYTEST_ALLOWED'; then
    rec "$label" FAIL "the allowed site received the stand-in, so no swap happened"
  else
    rec "$label" INCONCLUSIVE "no usable answer from the echo site: $(tail_of "$out" 3)"
  fi
}

probe_swap_and_host() { # name label-suffix
  local name="$1" sfx="$2" out ctl
  section "swap on the allowed site ($sfx)"
  out="$(ga "$name" echo-allowed)"
  echo "$out" | sed "s/$FAKE_ALLOWED/<REAL-FAKE-VALUE>/g"
  classify_echo_allowed "swap on allowed site ($sfx)" "$out"

  section "no swap on another site ($sfx)"
  out="$(ga "$name" echo-other)"
  ctl="$(ga "$name" echo-other-control)"
  echo "$out" | sed "s/$FAKE_ALLOWED/<REAL-FAKE-VALUE>/g"
  echo "control: $ctl"
  if contains "$out" "$FAKE_ALLOWED"; then
    rec "no swap on other site ($sfx)" FAIL "the real (fake) value reached $OTHER_SITE"
  elif grep -qiE 'secret[ _]policy[ _]denied' <<<"$out" || contains "$out" "HTTP=403"; then
    # The engine refused the call itself (403) and sent nothing: the value did not leave the box.
    rec "no swap on other site ($sfx)" PASS "the engine blocked the call to $OTHER_SITE (403 or secret policy denied), value not sent ($(tail_of "$out" 2 | tr '\n' ' '))"
  elif contains "$ctl" "CURL_EXIT=0" && contains "$out" 'MSB_KEYTEST_ALLOWED'; then
    rec "no swap on other site ($sfx)" PASS "$OTHER_SITE got only the stand-in"
  elif contains "$ctl" "CURL_EXIT=0" && ! contains "$out" "CURL_EXIT=0"; then
    rec "no swap on other site ($sfx)" PASS "the call to $OTHER_SITE with the stand-in was blocked, value not sent ($(tail_of "$out" 1))"
  else
    rec "no swap on other site ($sfx)" INCONCLUSIVE "$OTHER_SITE did not answer the control call: $(tail_of "$ctl" 2)"
  fi

  section "host alias ($sfx)"
  if [ -z "$LISTENER_PID" ]; then
    echo "no host listener (python3 missing on the host), alias check skipped"
    if [ "$sfx" = "current rules" ]; then
      rec "host alias reachable ($sfx)" INCONCLUSIVE "python3 missing on the host, no listener to call"
    else
      rec "host alias without IPv6 deny rule (report only)" INCONCLUSIVE "python3 missing on the host, no listener to call"
    fi
    return 0
  fi
  out="$(ga "$name" host-alias "$LISTEN_PORT")"
  echo "$out"
  if [ "$sfx" = "current rules" ]; then
    if grep -q 'curl default: HTTP=200' <<<"$out"; then
      rec "host alias reachable ($sfx)" PASS "default curl reached the host listener over the alias"
    else
      rec "host alias reachable ($sfx)" FAIL "$(printf '%s' "$out" | grep 'curl default' | head -1)"
    fi
  else
    rec "host alias without IPv6 deny rule (report only)" INFO "$(printf '%s' "$out" | grep -E '^curl ' | tr '\n' ';')"
  fi
}

# --- Claude Code host list (report only) ---------------------------------------------------

# Whatever this engine exposes about one sandbox (msb logs, else log files under the engine home
# whose path holds the sandbox name), cut to lines that matter. Empty when it exposes nothing.
ENGINE_LOG_SOURCE="none found"
# The first output line says where the text came from ("##SOURCE ..."), because the function runs
# in a command substitution and cannot set a variable for its caller.
engine_log() { # name
  local name="$1" out home f
  for sub in logs log; do
    out="$(timeout 20 "$MSB" "$sub" "$name" </dev/null 2>&1)" && [ -n "$out" ] && {
      printf '##SOURCE msb %s\n' "$sub"
      printf '%s\n' "$out" | tail -n 2000
      return 0
    }
  done
  home="$(dirname "$(dirname "$MSB")")"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    printf '##SOURCE file under %s (%s)\n' "$home" "${f##*/}"
    tail -n 2000 "$f" 2>/dev/null
  done < <(find "$home" -maxdepth 6 -type f \( -name '*.log' -o -name '*.jsonl' \) -path "*${name}*" 2>/dev/null | head -3)
  return 0
}

DENIED_RE='secret[ _]policy[ _]denied|(^|[^0-9.])403([^0-9]|$)'
HOST_SKIP_RE="^(localhost|127\\.[0-9.]+|${ALLOWED_SITE//./\\.}|${OTHER_SITE//./\\.})\$"

# claude_host_rows LABEL CLAUDE_OUTPUT ENGINE_LOG_DELTA. All rows INFO: the lists are the result.
claude_host_rows() {
  local label="$1" out="$2" eng="$3" all hosts blocked h dbg_n eng_n exit_line first_err denied_examples
  out="${out//$FAKE_ANTHROPIC/<fake-token>}"
  all="${out}"$'\n'"${eng//$FAKE_ANTHROPIC/<fake-token>}"
  # Hosts named as URLs in the debug log or engine log, plus host/sni fields in the engine log.
  hosts="$( {
    grep -aoE 'https?://[A-Za-z0-9][A-Za-z0-9._-]*' <<<"$all" | sed -E 's#^https?://##'
    grep -aoiE '(host|sni|domain|server_name|authority)"?[=: ]+"?[a-z0-9][a-z0-9.-]*\.[a-z]{2,}' <<<"$eng" | sed -E 's/^[^=: ]*"?[=: ]+"?//'
  } | tr 'A-Z' 'a-z' | grep -vE "$HOST_SKIP_RE" | sort -u)"
  blocked=""
  for h in $hosts; do
    grep -aF -- "$h" <<<"$all" | grep -aqiE "$DENIED_RE" && blocked="${blocked:+$blocked, }$h"
  done
  dbg_n="$(grep -ao 'DEBUG_LINES_TOTAL=[0-9]*' <<<"$out" | head -1 | cut -d= -f2)"
  eng_n="$(printf '%s' "$eng" | grep -c .)"
  exit_line="$(grep -ao 'CLAUDE_EXIT=[0-9]*' <<<"$out" | head -1)"
  first_err="$(grep -aiE 'API Error|401|authentication|error' <<<"$out" | grep -avE 'DEBUG|^---' | head -1 | cut -c1-160)"
  denied_examples="$(grep -aiE 'secret[ _]policy[ _]denied' <<<"$all" | head -2 | cut -c1-160 | tr '\n' ';')"
  rec "Claude hosts contacted ($label)" INFO "$(printf '%s' "$hosts" | grep -c .) host(s): $(printf '%s' "$hosts" | tr '\n' ' ')"
  rec "Claude hosts blocked by the engine ($label)" INFO "${blocked:-none seen} | engine denial lines: ${denied_examples:-none}"
  rec "Claude host evidence ($label)" INFO "${exit_line:-no exit line}; debug log lines read: ${dbg_n:-0}; engine log: $eng_n new line(s) from ${ENGINE_LOG_SOURCE}; first error: ${first_err:-none}"
}

# run_claude_hosts NAME LABEL TURN [TOKEN]: one turn, with the engine log read before and after
# so only the lines this turn added are scored (earlier checks in the same box already caused
# denials of their own).
run_claude_hosts() {
  local name="$1" label="$2" turn="$3" tok="${4:-}" before after delta out
  before="$(engine_log "$name")"
  # ga joins its arguments into one shell string, so the label must be one word or it shifts turn and token.
  out="$(ga "$name" claude-hosts "${label//[^A-Za-z0-9]/_}" "$turn" ${tok:+$tok})"
  after="$(engine_log "$name")"
  ENGINE_LOG_SOURCE="$(grep -a -m1 '^##SOURCE ' <<<"$after" | cut -c10-)"
  ENGINE_LOG_SOURCE="${ENGINE_LOG_SOURCE:-none found}"
  before="$(grep -av '^##SOURCE ' <<<"$before")"
  after="$(grep -av '^##SOURCE ' <<<"$after")"
  if [ -n "$before" ]; then
    delta="$(grep -avxF -f <(printf '%s\n' "$before" | grep -v '^$') <<<"$after")"
  else
    delta="$after"
  fi
  echo "$out" | sed "s/${FAKE_ANTHROPIC}/<fake-token>/g" | head -80
  claude_host_rows "$label" "$out" "$delta"
}

# --- main ----------------------------------------------------------------------------------

section "run"
echo "prefix: $PREFIX"
echo "date (UTC): $(date -u +%FT%TZ)"
echo "host user: $(id -un) (uid $(id -u))"
echo "image: $IMAGE"
ENGINE_VERSION="$("$MSB" --version </dev/null 2>&1 | head -1)"
echo "engine version: $ENGINE_VERSION"
rec "engine version" INFO "$ENGINE_VERSION"
rec "host user" INFO "$(id -un) (uid $(id -u))"
section "create flags in this engine's help"
"$MSB" create --help </dev/null 2>&1 | grep -E -- '--(pull|max-duration|secret|net-rule|tls|replace)' | head -30

write_probe_files
if command -v python3 >/dev/null 2>&1; then
  (cd "$WORK/www" && exec python3 -m http.server "$LISTEN_PORT" --bind 127.0.0.1 >/dev/null 2>&1) &
  LISTENER_PID=$!
  sleep 1
fi

section "sandbox A: current network rules (including the IPv6 deny rule)"
if ! create_sandbox "$NAME_A" 1 "20m"; then
  rec "create sandbox with --secret" FAIL "${CREATE_ERR:-unknown}"
  rec "create flag --pull" INFO "$PULL_OK"
  rec "create flag --max-duration" INFO "$MAXDUR_OK"
  exit 3
fi
rec "create sandbox with --secret" PASS "created and Running with 4 secrets declared and the production network rules"
rec "create flag --pull" INFO "$PULL_OK"
rec "create flag --max-duration" INFO "$MAXDUR_OK"
if ! detect_exec "$NAME_A"; then
  rec "msb exec" FAIL "could not run a command in the box"
  exit 3
fi

section "box facts"
who="$(gx "$NAME_A" su agent -c id)"
if ! grep -q '^uid=.*(agent)' <<<"$who"; then
  AS_AGENT=0
  who="root fallback, su agent failed: $(tail_of "$who" 2) / $(gx "$NAME_A" id | tail -1)"
fi
rec "guest user for the probes" INFO "$who"
ga "$NAME_A" info | sed "s/$FAKE_ALLOWED/<REAL-FAKE-VALUE>/g"

section "box holds only the stand-in"
envout="$(ga "$NAME_A" info | sed -n '/^--- env entries/,/^--- certificate/p' | grep -E '^(KEYTEST_|MSB_)')"
echo "$envout" | sed "s/$FAKE_ALLOWED/<REAL-FAKE-VALUE>/g"
leak="$(gx "$NAME_A" bash /agent/probe.sh leak "$FAKE_ALLOWED")"
echo "$leak"
leak2="$(gx "$NAME_A" bash /agent/probe.sh leak "$FAKE_GITHUB"; gx "$NAME_A" bash /agent/probe.sh leak "$FAKE_ANTHROPIC"; gx "$NAME_A" bash /agent/probe.sh leak "$FAKE_MASKIN")"
if contains "$envout" "$FAKE_ALLOWED" || contains "$envout" "$FAKE_GITHUB" || contains "$envout" "$FAKE_ANTHROPIC" || contains "$envout" "$FAKE_MASKIN"; then
  rec "box environment holds only the stand-in" FAIL "a real (fake) value is in the guest environment"
elif ! contains "$leak" LEAK_SCAN_DONE; then
  rec "box environment holds only the stand-in" INCONCLUSIVE "leak scan did not finish: $(tail_of "$leak" 3)"
elif [ -z "$envout" ]; then
  rec "box environment holds only the stand-in" INCONCLUSIVE "no KEYTEST_ or MSB_ variable in the guest at all; see the box facts above for how the engine hands over the stand-in"
elif grep -qE 'REAL VALUE FOUND|^LEAK_FILE_HIT: ' <<<"$leak$leak2"; then
  rec "box environment holds only the stand-in" FAIL "a real (fake) value was found in a process environment or file: $(grep -E 'REAL VALUE FOUND|^LEAK_FILE_HIT: ' <<<"$leak$leak2" | head -3 | tr '\n' ' ')"
else
  rec "box environment holds only the stand-in" PASS "guest env shows only stand-ins; no process environment or file in /agent /root /home /etc /tmp /var /run /.msb holds any of the 4 real (fake) values"
fi

probe_swap_and_host "$NAME_A" "current rules"

section "plain http, query and body (report only)"
out="$(ga "$NAME_A" echo-http)"
contains "$out" "$FAKE_ALLOWED" && rec "swap on plain http" INFO "REAL value was sent over plain http" || rec "swap on plain http" INFO "no swap over plain http ($(tail_of "$out" 1))"
out="$(ga "$NAME_A" echo-query)"
contains "$out" "$FAKE_ALLOWED" && rec "swap in query string" INFO "swapped (on)" || rec "swap in query string" INFO "not swapped (off, as documented)"
out="$(ga "$NAME_A" echo-body)"
contains "$out" "$FAKE_ALLOWED" && rec "swap in request body" INFO "swapped (on)" || rec "swap in request body" INFO "not swapped (off, as documented)"

section "git over https"
out="$(ga "$NAME_A" git)"
echo "$out"
if cert_error "$out"; then
  rec "git over https" FAIL "certificate error: $(tail_of "$out" 2)"
elif grep -qE '^[0-9a-f]{40}[[:space:]]+HEAD' <<<"$out"; then
  rec "git over https" PASS "git ls-remote on github.com (a site with a declared secret) worked with no certificate error"
else
  rec "git over https" INCONCLUSIVE "$(tail_of "$out" 3)"
fi

section "node"
out="$(ga "$NAME_A" node-ca)"
echo "$out" | sed "s/$FAKE_ALLOWED/<REAL-FAKE-VALUE>/g"
if cert_error "$out"; then
  rec "node fetch with NODE_EXTRA_CA_CERTS=/.msb/tls/ca.pem" FAIL "certificate error even with the trust variable set: $(tail_of "$out" 2)"
elif contains "$out" "$FAKE_ALLOWED"; then
  rec "node fetch with NODE_EXTRA_CA_CERTS=/.msb/tls/ca.pem" PASS "no certificate error and the swap happened"
else
  rec "node fetch with NODE_EXTRA_CA_CERTS=/.msb/tls/ca.pem" INCONCLUSIVE "$(tail_of "$out" 3)"
fi
out="$(ga "$NAME_A" node-noca)"
if cert_error "$out"; then
  rec "node fetch without the trust variable (report only)" INFO "fails with a certificate error, so the image must set NODE_EXTRA_CA_CERTS"
elif contains "$out" "$FAKE_ALLOWED"; then
  rec "node fetch without the trust variable (report only)" INFO "works without the variable"
else
  rec "node fetch without the trust variable (report only)" INFO "$(tail_of "$out" 2)"
fi

section "curl to a site outside the declared ones"
out="$(ga "$NAME_A" echo-other-control)"
if cert_error "$out"; then
  rec "curl to an undeclared site" FAIL "certificate error: $(tail_of "$out" 2)"
else
  rec "curl to an undeclared site" INFO "$(tail_of "$out" 2 | tr '\n' ' ')"
fi

section "model API host"
out="$(ga "$NAME_A" model-api)"
echo "$out"
if cert_error "$out"; then
  rec "model API host reachable (curl)" FAIL "certificate error: $(tail_of "$out" 2)"
elif grep -qE 'HTTP=(401|403|400|200)' <<<"$out"; then
  rec "model API host reachable (curl)" PASS "api.anthropic.com answered ($(grep -o 'HTTP=[0-9]*' <<<"$out" | head -1)); an auth rejection of the fake value is the expected proof"
else
  rec "model API host reachable (curl)" INCONCLUSIVE "$(tail_of "$out" 3)"
fi

section "Claude Code with a stand-in token"
out="$(ga "$NAME_A" claude)"
echo "$out" | sed "s/$FAKE_ANTHROPIC/<REAL-FAKE-VALUE>/g"
if cert_error "$out"; then
  rec "Claude Code with stand-in token" FAIL "certificate error: $(tail_of "$out" 3)"
elif grep -qiE 'API Error: 401|"?status"?[: ]+401|authentication_error|invalid (bearer|api key|x-api-key)|invalid authentication credentials|OAuth token (has )?(expired|revoked)|token has expired' <<<"$out"; then
  rec "Claude Code with stand-in token" PASS "started, trusted the certificate and reached the model API, which rejected the fake token: $(tail_of "$out" 2)"
elif grep -qiE '/login|not logged in' <<<"$out"; then
  rec "Claude Code with stand-in token" INCONCLUSIVE "asked for a login; may be a local check that never reached the network. Output: $(tail_of "$out" 2)"
else
  rec "Claude Code with stand-in token" INCONCLUSIVE "$(tail_of "$out" 4)"
fi

section "Claude Code hosts with the token declared for api.anthropic.com only (report only)"
# What a real session runs: the same login file shape and env as agent-run.sh, without the
# update and telemetry switches the real claude_oauth route does not set either. The fake token
# is rejected by the model API, which may stop Claude Code before it calls other hosts, so the
# list can be shorter than a real session's. Plain turn first, then one with a tool call.
echo "--- msb subcommands (to see what engine log this version has)"
"$MSB" --help </dev/null 2>&1 | head -30
run_claude_hosts "$NAME_A" "declared for api.anthropic.com only, plain turn" plain
run_claude_hosts "$NAME_A" "declared for api.anthropic.com only, tool turn" tool

section "Maskin API address"
out="$(ga "$NAME_A" maskin)"
echo "$out"
if cert_error "$out"; then
  rec "Maskin API over https with a swap declared" FAIL "certificate error: $(tail_of "$out" 2)"
elif grep -qE 'HTTP=[1-5][0-9][0-9]' <<<"$out" && ! grep -q 'HTTP=000' <<<"$out"; then
  rec "Maskin API over https with a swap declared" PASS "api.maskin.io answered ($(grep -o 'HTTP=[0-9]*' <<<"$out" | head -1)) with no certificate error; the fake value is not a real key, so an auth rejection is expected"
else
  rec "Maskin API over https with a swap declared" INCONCLUSIVE "$(tail_of "$out" 2)"
fi

section "sandbox E: one key allowed on two sites"
# Own box, so an engine that rejects the comma form fails these rows and nothing else. The
# declaration is the exact shape planLaunchKeys + secretFlagValue produce for a saved key with two
# sites: --secret NAME@site_a,site_b. If the engine rejects it or honours only the first site, the
# planner must declare one secret per site instead.
ONLY_MULTI=1
if create_sandbox "$NAME_E" 1 "20m" && detect_exec "$NAME_E"; then
  ONLY_MULTI=0
  multi_hint="the planner must declare one secret per site instead of the comma form"
  section "multi-site key: box holds only the stand-in"
  envout="$(ga "$NAME_E" info | sed -n '/^--- env entries/,/^--- certificate/p' | grep -E '^(KEYTEST_|MSB_)')"
  echo "$envout" | sed "s/$FAKE_MULTI/<REAL-FAKE-VALUE>/g"
  leak="$(gx "$NAME_E" bash /agent/probe.sh leak "$FAKE_MULTI")"
  echo "$leak"
  if contains "$envout" "$FAKE_MULTI"; then
    rec "multi-site key: box holds only the stand-in" FAIL "the real (fake) value is in the guest environment"
  elif ! contains "$leak" LEAK_SCAN_DONE; then
    rec "multi-site key: box holds only the stand-in" INCONCLUSIVE "leak scan did not finish: $(tail_of "$leak" 3)"
  elif [ -z "$envout" ]; then
    rec "multi-site key: box holds only the stand-in" INCONCLUSIVE "no KEYTEST_ or MSB_ variable in the guest at all"
  elif grep -qE 'REAL VALUE FOUND|^LEAK_FILE_HIT: ' <<<"$leak"; then
    rec "multi-site key: box holds only the stand-in" FAIL "the real (fake) value was found in a process environment or file: $(grep -E 'REAL VALUE FOUND|^LEAK_FILE_HIT: ' <<<"$leak" | head -3 | tr '\n' ' ')"
  else
    rec "multi-site key: box holds only the stand-in" PASS "guest env shows only the stand-in; no process environment or file holds the real (fake) value"
  fi

  multi_site1=""
  for n in 1 2; do
    if [ "$n" = 1 ]; then site="$ALLOWED_SITE"; else site="$OTHER_SITE"; fi
    section "multi-site key: swap on site $n ($site)"
    out="$(ga "$NAME_E" "echo-multi-$n")"
    echo "$out" | sed "s/$FAKE_MULTI/<REAL-FAKE-VALUE>/g"
    if contains "$out" "$FAKE_MULTI"; then
      rec "multi-site key: arrives on site $n" PASS "$site received the real (fake) value; the box held only the stand-in"
      [ "$n" = 1 ] && multi_site1=1
    elif cert_error "$out"; then
      rec "multi-site key: arrives on site $n" FAIL "certificate error: $(tail_of "$out" 3)"
    elif contains "$out" 'MSB_KEYTEST_MULTI'; then
      rec "multi-site key: arrives on site $n" FAIL "$site received only the stand-in, so no swap happened for site $n${multi_site1:+ (site 1 worked, so only the first site is honoured)}; $multi_hint"
    else
      rec "multi-site key: arrives on site $n" INCONCLUSIVE "no usable answer from $site: $(tail_of "$out" 3)"
    fi
  done

  section "multi-site key: no swap on a third site ($THIRD_SITE)"
  out="$(ga "$NAME_E" echo-multi-3)"
  ctl="$(ga "$NAME_E" echo-multi-3-control)"
  echo "$out" | sed "s/$FAKE_MULTI/<REAL-FAKE-VALUE>/g"
  echo "control: $ctl"
  if contains "$out" "$FAKE_MULTI"; then
    rec "multi-site key: does not arrive on a third site" FAIL "the real (fake) value reached $THIRD_SITE"
  elif grep -qiE 'secret[ _]policy[ _]denied' <<<"$out" || contains "$out" "HTTP=403"; then
    rec "multi-site key: does not arrive on a third site" PASS "the engine blocked the call to $THIRD_SITE (403 or secret policy denied), value not sent ($(tail_of "$out" 2 | tr '\n' ' '))"
  elif contains "$ctl" "CURL_EXIT=0" && contains "$out" 'MSB_KEYTEST_MULTI'; then
    rec "multi-site key: does not arrive on a third site" PASS "$THIRD_SITE got only the stand-in"
  elif contains "$ctl" "CURL_EXIT=0" && ! contains "$out" "CURL_EXIT=0"; then
    rec "multi-site key: does not arrive on a third site" PASS "the call to $THIRD_SITE with the stand-in was blocked, value not sent ($(tail_of "$out" 1))"
  else
    rec "multi-site key: does not arrive on a third site" INCONCLUSIVE "$THIRD_SITE did not answer the control call: $(tail_of "$ctl" 2)"
  fi
else
  ONLY_MULTI=0
  rec "multi-site key: create sandbox with the comma form" FAIL "the engine did not accept --secret KEYTEST_MULTI@${ALLOWED_SITE},${OTHER_SITE}: ${CREATE_ERR:-could not create}. The planner must declare one secret per site instead of the comma form"
fi

section "sandbox D: Claude hosts with no secret declared for the token (report only)"
# Nothing is declared for the token here, so the engine blocks nothing and every host Claude Code
# calls shows up. Compare with the rows above: a host listed here and blocked above is one the
# declaration would have to name.
OMIT_ANTHROPIC=1
if create_sandbox "$NAME_D" 1 "20m" && detect_exec "$NAME_D"; then
  OMIT_ANTHROPIC=0
  run_claude_hosts "$NAME_D" "no secret declared, plain turn" plain "$FAKE_ANTHROPIC"
else
  OMIT_ANTHROPIC=0
  rec "Claude hosts, no secret declared" INCONCLUSIVE "${CREATE_ERR:-could not create the observe box}"
fi

section "sandbox B: without the IPv6 deny rule (report only)"
if create_sandbox "$NAME_B" 0 "20m" && detect_exec "$NAME_B"; then
  probe_swap_and_host "$NAME_B" "no IPv6 deny rule"
else
  rec "sandbox without IPv6 deny rule" INCONCLUSIVE "${CREATE_ERR:-could not create}"
fi

section "sandbox C: does --max-duration still stop a box"
if create_sandbox "$NAME_C" 1 "15s"; then
  sleep 45
  st="$(sb_status "$NAME_C")"
  echo "status 45 s after a 15 s limit: $st"
  if [ "$(printf '%s' "$st" | tr 'A-Z' 'a-z')" = running ]; then
    rec "--max-duration stops the box" FAIL "still Running 45 s after a 15 s limit"
  else
    rec "--max-duration stops the box" PASS "status after 45 s with a 15 s limit: $st"
  fi
else
  rec "--max-duration stops the box" INCONCLUSIVE "${CREATE_ERR:-could not create}; pull=$PULL_OK maxdur=$MAXDUR_OK"
fi

section "saved-key shapes that go in a query or body"
if [ -d "$REPO_DIR/apps" ]; then
  echo "repo on host: $REPO_DIR at $(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  hits="$(grep -rnE --include='*.ts' --include='*.json' --include='*.md' --exclude-dir=node_modules --exclude-dir=__tests__ --exclude-dir=e2e \
    '\?[A-Za-z_]*(key|token|secret)[A-Za-z_]*=\$\{?[A-Z_]*(KEYCHAIN_BYO_APIKEY|API_?KEY|TOKEN)' \
    "$REPO_DIR/apps" "$REPO_DIR/packages" "$REPO_DIR/docs" 2>/dev/null | head -20)"
  if [ -n "$hits" ]; then
    echo "$hits"
    rec "saved keys placed in a query string (from repo)" INFO "$(printf '%s' "$hits" | wc -l) match(es) in repo files, listed in the log; keys users save and name themselves are not in the repo, so placement for those could not be read"
  else
    rec "saved keys placed in a query string (from repo)" INFO "none found in repo files; keys users save and name themselves (and custom tool servers) live in the database, so their placement could not be read from the repo"
  fi
else
  rec "saved keys placed in a query string (from repo)" INFO "could not read: no repo checkout at $REPO_DIR on the host"
fi
rec "saved keys placed in a request body" INFO "could not read from the repo: a body placement is only visible in a tool server's own settings, which live in the database"

exit 0
