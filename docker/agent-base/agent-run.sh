#!/bin/bash
set -eo pipefail

# Source overflow env vars (values >1500 chars spilled here by the agent-server)
if [ -f /agent/.env-overflow.sh ]; then
  # shellcheck source=/dev/null
  source /agent/.env-overflow.sh
fi

# --- Engine certificate for Node ----------------------------------------------
# With saved keys hidden, the sandbox engine terminates TLS and installs its own certificate in
# the guest at /.msb/tls/ca.pem. curl and git read the system store, which the engine updates;
# Node does not, so every Node program in the box (Claude Code, tool servers) needs this variable
# or its https calls fail with a certificate error. Set it only when the file exists: on a
# session without the engine's certificate (switch off, local Docker) nothing changes, and Node
# prints no "file not found" warning. A value set from outside is left alone.
# An if block, not `[ -f ... ] && export`: under set -e a false test must not end the script.
if [ -z "${NODE_EXTRA_CA_CERTS:-}" ] && [ -r /.msb/tls/ca.pem ]; then
  export NODE_EXTRA_CA_CERTS=/.msb/tls/ca.pem
fi

# --- Scratch space: keep temp files OFF the RAM-backed /tmp ------------------
# microsandbox mounts the guest's /tmp as a 512 MB tmpfs (its MSB_TMPFS init
# handoff). That size is msb's own default, not ours: buildMsbCreateArgs in
# apps/agent-server/src/services/microsandbox.ts passes no --tmpfs, there is no
# msb config file on the host, and MSB_BIN is the only MSB_* key in the
# agent-server unit's environment. Verified on the Finland box 2026-09-16.
#
# Do NOT "fix" this by passing a bigger --tmpfs. msb documents the flag as
# "Mount a temporary in-memory filesystem" — it is RAM. On a 4 GB VM with no
# swap, a larger /tmp just converts a full disk into an OOM kill of the whole
# sandbox, which is a worse failure than the one it replaces.
#
# Why a full /tmp is catastrophic rather than merely annoying: the Claude Code
# harness writes its own Bash plumbing under $TMPDIR — the output FIFO created
# in run_agent_logged below, and the per-task .output files. Once /tmp fills,
# every Bash tool call returns a bare `Exit code 1` from *below* the command
# level (`pwd: write error: No space left on device`) whether or not the command
# itself succeeded, and the session never recovers. That error never reaches the
# session log, so afterwards the run looks like an unexplained wall of exit-1s.
# A single dependency install in a cloned repo fills 512 MB (incident
# 2026-09-16, session a9ac4d05 — blind for 45 minutes, 9 turns never acked).
#
# /agent is a virtiofs bind mount with hundreds of GB free, so put scratch there
# and let /tmp stay small and idle. pushSessionWorkspace excludes ./tmp from the
# session snapshot so this never inflates the workspace tarball.
AGENT_TMPDIR=/agent/tmp
mkdir -p "$AGENT_TMPDIR"
export TMPDIR="$AGENT_TMPDIR" TMP="$AGENT_TMPDIR" TEMP="$AGENT_TMPDIR"
# Package managers keep their own cache/store roots and do NOT honour TMPDIR —
# these are the writes that actually filled the tmpfs.
export npm_config_cache="$AGENT_TMPDIR/npm"
export npm_config_tmp="$AGENT_TMPDIR/npm-tmp"
export npm_config_store_dir="$AGENT_TMPDIR/pnpm-store"
export YARN_CACHE_FOLDER="$AGENT_TMPDIR/yarn"
export XDG_CACHE_HOME="$AGENT_TMPDIR/cache"
# Record both filesystems at boot. If a session ever wedges this way again, this
# is the first evidence of whether the redirect was actually in effect.
df -h "$AGENT_TMPDIR" /tmp 2>/dev/null | sed 's/^/[system] scratch: /' || true

# Committer identity for anything the agent commits. Overridable via env, but
# any override must stay on a domain we own (maskin.io / sindre.ai) — see
# setup_git_identity below.
GIT_IDENTITY_NAME="${GIT_IDENTITY_NAME:-Maskin Agent}"
GIT_IDENTITY_EMAIL="${GIT_IDENTITY_EMAIL:-agent@maskin.io}"

# Resolve a working URL for the agent-server (log ingest, input stream, completion
# signal). The server injects AGENT_SERVER_URL as http://host.microsandbox.internal:<port>,
# but on msb 0.5.7 that alias does not reliably resolve inside the VM, so every
# VM->host call silently fails (this is why logs never appeared and the completion
# signal never arrived). microsandbox routes the VM to the host via the per-sandbox
# gateway IP — the nameserver in /etc/resolv.conf — which msb rewrites to the host
# loopback. We probe the gateway IP first, then the injected alias, and keep the
# first candidate that actually answers /health. Forcing IPv4 avoids the IPv6
# happy-eyeballs path (the agent-server listens on 0.0.0.0 only). If nothing
# answers, AGENT_SERVER_URL is left unchanged (calls stay best-effort no-ops).
resolve_agent_server_url() {
  [ -z "$AGENT_SERVER_URL" ] && return
  local port gw cand deadline
  port="${AGENT_SERVER_URL##*:}"
  # /etc/resolv.conf is populated by microsandbox a few seconds after VM boot;
  # the create-time entrypoint runs before it's ready, so spin until it appears
  # (up to 15s) rather than falling through to the unreliable host alias.
  deadline=$(( $(date +%s) + 15 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    gw="$(awk '/^nameserver/{print $2; exit}' /etc/resolv.conf 2>/dev/null)"
    [ -n "$gw" ] && break
    sleep 1
  done
  for cand in ${gw:+"http://${gw}:${port}"} "$AGENT_SERVER_URL"; do
    if curl -4 -s -m 4 -o /dev/null "${cand}/health" 2>/dev/null; then
      AGENT_SERVER_URL="$cand"
      echo "[system] agent-server reachable at ${cand}"
      return
    fi
  done
  echo "[system] WARNING: agent-server not reachable from VM (tried gateway + alias)" >&2
}
resolve_agent_server_url

# Signal session completion so the agent-server tears down this microVM.
# A microsandbox `create`d VM is PERSISTENT: it does NOT power off when this
# script exits, because the guest's PID 1 is microsandbox's agentd, not us.
# Without this signal the sandbox sits "running" until the server's max-duration
# backstop fires (hours). The EXIT trap fires on normal completion, on `set -e`
# failure, and on most signals, so teardown is tied to the workload ending.
# Best-effort; --http1.0/--max-time stop a slow ingest from blocking VM exit.
# Only meaningful on the remote microsandbox path (AGENT_SERVER_URL set); the
# local Docker path manages container lifecycle itself.
report_complete() {
  # MUST be the first statement: $? is this script's exit status.
  local script_rc=$?
  # If run_agent never captured a real agent status (the agent was killed
  # before `wait` returned, install_runtime failed, `set -e` aborted us, ...)
  # then AGENT_EXIT_CODE is still its initial 0 and reporting it would post a
  # clean success for a session that failed. Fall back to the script's own
  # status, which is non-zero in exactly those cases.
  if [ "$AGENT_EXIT_CODE_CAPTURED" != "1" ]; then
    AGENT_EXIT_CODE=$script_rc
  fi
  if [ -n "$AGENT_SERVER_URL" ] && [ -n "$SESSION_ID" ]; then
    curl -4 -s --http1.0 --max-time 10 -X POST \
      "${AGENT_SERVER_URL}/sessions/${SESSION_ID}/complete" \
      -H "Content-Type: application/json" \
      -d "{\"exitCode\":${AGENT_EXIT_CODE}}" \
      -o /dev/null 2>/dev/null || true
  fi
}
trap report_complete EXIT

RUNTIME="${AGENT_RUNTIME:-claude-code}"
AGENT_EXIT_CODE=0
# Set to 1 only once `wait` has returned the agent's real status. Until then
# AGENT_EXIT_CODE is a placeholder and report_complete must not trust it.
AGENT_EXIT_CODE_CAPTURED=0
# Bounds the LINGERING-HOLDER case only: a stray process holding the write end
# of the output fifo means the shipper never sees EOF, so its own give-up clock
# (gated on stdinEnded) never starts and it would wait forever.
#
# It must NOT bound the case where the shipper has EOF'd and is legitimately
# still delivering. output-stream.js does not exit at EOF -- it exits once its
# backlog is acked, retrying for OUTPUT_STREAM_GIVE_UP_MS (300s) and then
# posting a give-up marker. That budget is deliberate: see the comment on
# GIVE_UP_AFTER_MS in output-stream.js, which records that a ~19s budget was
# measured as too short to survive a routine agent-server restart, destroying
# the buffered result envelope -- the agent's reply. So this value must stay
# ABOVE 300s + the 5s give-up POST, or we cut short the very mechanism that
# exists to survive that outage.
#
# KEEP IN SYNC with OUTPUT_STREAM_GIVE_UP_MS in docker/agent-base/output-stream.js.
LOG_DRAIN_GRACE_SECS="${LOG_DRAIN_GRACE_SECS:-330}"
# Validated because this is externally settable: session_config.env_vars passes
# unreserved keys straight into the container (session-manager.ts). A
# non-numeric value makes `sleep` fail instantly, which kills the reaper on its
# first statement and leaves `wait "$tee_pid"` unbounded -- silently restoring
# the multi-hour wedge this whole change exists to remove.
case "$LOG_DRAIN_GRACE_SECS" in
  ''|*[!0-9]*)
    echo "[system] WARNING: invalid LOG_DRAIN_GRACE_SECS '${LOG_DRAIN_GRACE_SECS}' -- using 330" >&2
    LOG_DRAIN_GRACE_SECS=330
    ;;
esac

# Install runtime if not already present
install_runtime() {
  case "$RUNTIME" in
    claude-code)
      if ! command -v claude &> /dev/null; then
        echo "[system] Installing Claude Code CLI..."
        npm install -g @anthropic-ai/claude-code 2>&1
      fi
      ;;
    codex)
      if ! command -v codex &> /dev/null; then
        echo "[system] Installing OpenAI Codex CLI..."
        npm install -g @openai/codex 2>&1
      fi
      ;;
    custom)
      echo "[system] Using custom runtime command"
      ;;
    *)
      echo "[error] Unknown runtime: $RUNTIME" >&2
      exit 1
      ;;
  esac
}

# Confirm the baked ~/.claude/skills -> /agent/skills symlink survived to
# runtime. Claude Code's Skill tool walks ~/.claude/skills for SKILL.md files;
# the agent-server stages workspace skills at /agent/skills on every dispatch
# (stageSessionSkills). Registration is baked at image build in the Dockerfile
# (single source of truth, no per-session work). The spike (task bf2ab627)
# resolved the loader/walker on cases A-C via $CLAUDE_CONFIG_DIR/skills as its
# discovery base — the literal ~/.claude/skills path is harness-write-protected
# in-session, so the spike could not create or verify it directly. This is the
# guard the spike named for that gap: if the Dockerfile ever regresses, a
# chown/COPY reorder ever clobbers the link, or entrypoint tampering removes
# it, the log line names it directly rather than showing up as silent
# "Unknown skill" from the Skill tool. Warning-only: a session with no
# workspace skills is degraded but still useful; exit 1 here would kill every
# session on any image regression, since agent-base ships to every dispatch.
assert_skills_symlink() {
  local expected="/agent/skills"
  local link="/home/agent/.claude/skills"
  if [ ! -L "$link" ]; then
    echo "[system] ERROR: ${link} is missing or not a symlink — workspace skills will not resolve" >&2
    return 0
  fi
  local target
  target=$(readlink "$link")
  if [ "$target" != "$expected" ]; then
    echo "[system] ERROR: ${link} points to '${target}', expected '${expected}' — workspace skills will not resolve" >&2
    return 0
  fi
  if [ ! -e "$link" ]; then
    echo "[system] ERROR: ${link} -> ${target} is a broken symlink (target missing) — workspace skills will not resolve" >&2
    return 0
  fi
  echo "[system] workspace skills registered: ${link} -> ${target}"
}

# Lean context (MASKIN_LEAN_CONTEXT=1; off unless set, so a session starts as it
# always has). Rollback is unsetting it, no image rebuild. When on:
#   - CLAUDE.md carries the persona and learnings, and only the always-on skills in
#     full. Every other skill stays at /agent/skills, where Claude Code lists it by
#     name and description and loads it through the Skill tool when it is needed.
#   - the bundled Claude Code skills and the built-in tools no agent uses are
#     switched off (see run_agent).
# Always-on skills are named in MASKIN_ALWAYS_ON_SKILLS (comma separated). Unset,
# it keeps the voice and working-way skills; set empty, it keeps none.
lean_context_on() {
  [ "${MASKIN_LEAN_CONTEXT:-}" = "1" ] || [ "${MASKIN_LEAN_CONTEXT:-}" = "true" ]
}

skill_always_on() {
  case ",${MASKIN_ALWAYS_ON_SKILLS-plain-english-voice,maskin-way-of-working}," in
    *",$1,"*) return 0 ;;
  esac
  return 1
}

# Most of the consolidated learnings file pasted at start (20 KB, the CTO's number).
LEARNINGS_MAX_BYTES=20480

# Build CLAUDE.md from system prompt + skills
build_context() {
  local context_file="/agent/workspace/CLAUDE.md"

  if [ -n "$SYSTEM_PROMPT" ]; then
    echo "$SYSTEM_PROMPT" > "$context_file"
    echo "" >> "$context_file"
  fi

  # Append skills — each skill lives at /agent/skills/<name>/SKILL.md
  # (agent-storage.ts pullWorkspaceSkillsForAgent), not as a flat <name>.md.
  # With lean context on, only the always-on skills are pasted in.
  if [ -d /agent/skills ] && [ "$(ls -A /agent/skills/*/SKILL.md 2>/dev/null)" ]; then
    local skills_heading_written=""
    local skill_name
    for f in /agent/skills/*/SKILL.md; do
      skill_name="$(basename "$(dirname "$f")")"
      if lean_context_on && ! skill_always_on "$skill_name"; then
        continue
      fi
      if [ -z "$skills_heading_written" ]; then
        echo "## Skills" >> "$context_file"
        echo "" >> "$context_file"
        skills_heading_written=1
      fi
      echo "### $skill_name" >> "$context_file"
      echo "" >> "$context_file"
      cat "$f" >> "$context_file"
      echo "" >> "$context_file"
    done
  fi

  # Append memory/learnings, capped so a huge memory file cannot eat the window.
  local learnings_bytes=0 learnings_capped=false
  local learnings_file="/agent/memory/consolidated-learnings.md"
  if [ -f "$learnings_file" ]; then
    local learnings_total
    learnings_total=$(wc -c < "$learnings_file" | tr -d ' ')
    echo "## Learnings" >> "$context_file"
    echo "" >> "$context_file"
    if [ "$learnings_total" -le "$LEARNINGS_MAX_BYTES" ]; then
      cat "$learnings_file" >> "$context_file"
      learnings_bytes=$learnings_total
    else
      # Keep the newest entries, which the agent appends at the end of the file.
      # Start the kept part on a heading so no entry is cut in the middle.
      local kept from_heading
      kept=$(tail -c "$LEARNINGS_MAX_BYTES" "$learnings_file" | tail -n +2)
      from_heading=$(printf '%s\n' "$kept" | awk '/^#+ /{found=1} found')
      [ -n "$from_heading" ] && kept=$from_heading
      printf '_Older learnings are left out here (%s bytes in the full file, cap %s). Read the full file at %s._\n\n' \
        "$learnings_total" "$LEARNINGS_MAX_BYTES" "$learnings_file" >> "$context_file"
      printf '%s\n' "$kept" >> "$context_file"
      learnings_bytes=$(printf '%s\n' "$kept" | wc -c | tr -d ' ')
      learnings_capped=true
    fi
    echo "" >> "$context_file"
  fi

  echo "[system] Context file written to $context_file"

  # One machine-readable line: the session manager reads it for the session-start
  # event and warns when the persona or the whole start prompt is very large.
  local persona_bytes total_bytes
  persona_bytes=$(printf '%s' "$SYSTEM_PROMPT" | wc -c | tr -d ' ')
  total_bytes=$(( $(wc -c < "$context_file" | tr -d ' ') + $(printf '%s' "$ACTION_PROMPT" | wc -c | tr -d ' ') ))
  echo "[system] start prompt size: persona_bytes=${persona_bytes} total_bytes=${total_bytes} learnings_bytes=${learnings_bytes} learnings_capped=${learnings_capped}"
}

# Configure MCP servers — writes config file and sets MCP_CONFIG_FILE for run_agent
MCP_CONFIG_FILE=""

STRIP_IMAGES_PROXY_PORT=9334
STRIP_IMAGES_PROXY_UP=""

# Start a local proxy in front of the model endpoint that replaces image blocks
# with a text note, and repoint ANTHROPIC_BASE_URL at it. Only runs when
# llm-routing.ts set MASKIN_STRIP_IMAGES=1 for a text-only model: such a model
# answers any request holding an image (e.g. a playwright screenshot tool
# result) with a 400 that ends the turn. Best-effort: if the proxy fails to
# start, ANTHROPIC_BASE_URL is left pointing at the real endpoint.
setup_strip_images_proxy() {
  # `return 0`, not a bare `return`: that would pass on the failed test's status
  # (1), and `set -e` would abort the whole script for every non-stripping session.
  # Also needed when only provider exclusions are set: the proxy injects them.
  # Also needed for the time-to-first-token guard (MASKIN_TTFT_TIMEOUT_MS).
  # Also needed for the on-demand tool loader (MASKIN_TOOL_LOADER).
  [ "$MASKIN_STRIP_IMAGES" = "1" ] || [ -n "$MASKIN_PROVIDER_PREFS" ] || [ -n "$MASKIN_TTFT_TIMEOUT_MS" ] || [ "$MASKIN_TOOL_LOADER" = "1" ] || return 0
  [ -z "$ANTHROPIC_BASE_URL" ] && return 0
  node /strip-images-proxy.js "$STRIP_IMAGES_PROXY_PORT" "$ANTHROPIC_BASE_URL" \
    > >(tee "${TMPDIR:-/tmp}/strip-images-proxy.log" | sed -u 's/^/[strip-images-proxy] /' >&2) 2>&1 &
  local proxy_pid=$!
  local deadline=$(( $(date +%s) + 3 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if ! kill -0 "$proxy_pid" 2>/dev/null; then
      echo "[system] WARNING: strip-images-proxy exited immediately, using ANTHROPIC_BASE_URL directly" >&2
      return
    fi
    grep -q "listening on" "${TMPDIR:-/tmp}/strip-images-proxy.log" 2>/dev/null && break
    sleep 0.2
  done
  if grep -q "listening on" "${TMPDIR:-/tmp}/strip-images-proxy.log" 2>/dev/null; then
    echo "[system] strip-images proxy up, routing ANTHROPIC_BASE_URL through 127.0.0.1:${STRIP_IMAGES_PROXY_PORT}"
    export ANTHROPIC_BASE_URL="http://127.0.0.1:${STRIP_IMAGES_PROXY_PORT}"
    STRIP_IMAGES_PROXY_UP=1
  else
    echo "[system] WARNING: strip-images-proxy did not confirm startup, using ANTHROPIC_BASE_URL directly" >&2
  fi
}

# On the Maskin-funded route (MASKIN_TOOL_LOADER=1) the proxy above sends MCP
# tools by name only; this adds the load_tool server the agent uses to bring in
# the definitions it needs (tool-loader.js). Skipped when the proxy is not up,
# so an agent never has tools listed by name with no way to load them. Rollback
# is unsetting MASKIN_FALLBACK_TOOL_LOADER on apps/dev (it is off unless set), no image rebuild.
add_tool_loader_server() {
  [ "$MASKIN_TOOL_LOADER" = "1" ] && [ "$STRIP_IMAGES_PROXY_UP" = "1" ] && [ -n "$MCP_CONFIG_FILE" ] || return 0
  local patched
  if patched=$(jq -c '.mcpServers.toolloader = {command: "node", args: ["/tool-loader.js", "mcp"]}' "$MCP_CONFIG_FILE"); then
    printf '%s' "$patched" > "$MCP_CONFIG_FILE"
    echo "[system] tool loader added: MCP tools are sent by name, load_tool loads a definition on request"
  else
    echo "[system] WARNING: could not add the tool loader to the MCP config, tools stay fully loaded" >&2
  fi
}

# --- Guarded MCP servers (BYO integrations) ----------------------------------
# The API rewrites each custom-extension MCP server to run behind the guard
# wrapper: `maskin-mcp-guard -- <real command>`. The wrapper is what enforces
# the per-tool allowlist, so a guarded server must NEVER run without it. This
# image is the only place that knows whether the wrapper is really here, so the
# check lives here and fails closed: if the wrapper is missing or does not run,
# the server is dropped from the MCP config and the reason is logged. The agent
# then does not get that server at all; it never gets it unguarded.
MCP_GUARD_NAME="maskin-mcp-guard"

# True when the wrapper command exists and answers --version. The version run
# catches a wrapper that is present but cannot execute (no node, bad file).
# Returns the test's status on purpose: callers use it in an `if`.
mcp_guard_runs() {
  command -v "$1" > /dev/null 2>&1 && timeout 10 "$1" --version > /dev/null 2>&1
}

# Session-start log line: which wrapper version this session's image carries.
# This line is the rollout evidence (a green image workflow proves nothing: the
# restart step is continue-on-error), so grep a real session log for it.
log_mcp_guard_version() {
  local version
  if command -v "$MCP_GUARD_NAME" > /dev/null 2>&1 \
    && version=$(timeout 10 "$MCP_GUARD_NAME" --version 2>&1); then
    # --version prints "maskin-mcp-guard 0.1.0"; log "version: 0.1.0", not the name twice.
    version="${version//$'\n'/ }"
    echo "[system] ${MCP_GUARD_NAME} version: ${version#"${MCP_GUARD_NAME}" }"
  else
    echo "[system] ${MCP_GUARD_NAME} not available in this image: guarded MCP servers will be dropped"
  fi
  return 0
}

# Takes a merged {"mcpServers": {...}} config and prints it with every guarded
# server removed whose wrapper command is not usable here. Unguarded servers
# are never touched. The reason for each drop goes to stderr, the config to
# stdout.
drop_unavailable_guarded_servers() {
  local config="$1"
  local guarded_filter='(.value.command // "" | tostring | split("/") | last) == $g'
  local cmd bad='[]'
  while IFS= read -r cmd; do
    if [ -n "$cmd" ] && ! mcp_guard_runs "$cmd"; then
      bad=$(jq -c --arg c "$cmd" '. + [$c]' <<< "$bad")
    fi
  done < <(printf '%s' "$config" | jq -r --arg g "$MCP_GUARD_NAME" \
    "[.mcpServers | to_entries[] | select($guarded_filter) | .value.command | tostring] | unique[]")

  if [ "$bad" = '[]' ]; then
    printf '%s' "$config"
    return 0
  fi

  printf '%s' "$config" | jq -r --arg g "$MCP_GUARD_NAME" --argjson bad "$bad" \
    ".mcpServers | to_entries[] | select($guarded_filter and ((.value.command | tostring) as \$c | \$bad | any(. == \$c))) | .key" \
    | while IFS= read -r name; do
      echo "[system] WARNING: MCP server '${name}' dropped: it must run behind ${MCP_GUARD_NAME}, which is missing or not runnable in this image (fail closed, server not started)" >&2
    done
  printf '%s' "$config" | jq -c --arg g "$MCP_GUARD_NAME" --argjson bad "$bad" \
    ".mcpServers |= with_entries(select(($guarded_filter and ((.value.command | tostring) as \$c | \$bad | any(. == \$c))) | not))"
}

setup_mcps() {
  # Skip if no MCP config provided
  if [ -z "$AGENT_MCP_JSON" ] && [ -z "$MCP_SERVERS_JSON" ]; then
    return 0
  fi

  local mcp_config="${TMPDIR:-/tmp}/mcp-config.json"
  local empty='{}'
  local agent_config="${AGENT_MCP_JSON:-$empty}"
  local session_config="${MCP_SERVERS_JSON:-$empty}"

  # Merge agent + session MCP configs (session overrides agent for same-named servers)
  local merged
  merged=$(printf '%s\n%s' "$agent_config" "$session_config" | jq -s '
    { mcpServers: ((.[0].mcpServers // {}) * (.[1].mcpServers // {})) }
  ')

  # Fail closed on guarded servers: drop any whose wrapper is not usable here.
  merged=$(drop_unavailable_guarded_servers "$merged")

  # Agents no longer get a browser sidecar (their computer replaces it), so
  # nothing sets BROWSER_CDP_URL. Older agent configs may still carry a
  # Playwright entry that references the literal ${BROWSER_CDP_URL} placeholder;
  # envsubst would expand it to an empty string and Playwright would try to
  # launch Chrome locally, so drop those entries. An operator who really did set
  # BROWSER_CDP_URL on the agent keeps theirs.
  if [ -z "$BROWSER_CDP_URL" ]; then
    merged=$(echo "$merged" | jq '
      .mcpServers = (.mcpServers | with_entries(
        select((.value | tostring | contains("${BROWSER_CDP_URL}")) | not)
      ))
    ')
  fi

  # Stdio tool servers inherit the whole container environment, Maskin API key
  # and GitHub tokens included. Launch each one through env -u for the credential
  # variables its own env block does not name (mcp-scrub-env.jq has the rules).
  # MASKIN_MCP_ENV_SCRUB=off is the rollback: it skips the rewrite from the next
  # session on, no image rebuild (apps/dev forwards it from its own environment).
  local scrub_filter="${MCP_SCRUB_ENV_FILTER:-/mcp-scrub-env.jq}"
  if [ "$MASKIN_MCP_ENV_SCRUB" != "off" ]; then
    if [ -f "$scrub_filter" ]; then
      merged=$(echo "$merged" | jq -f "$scrub_filter")
    else
      echo "[system] WARNING: $scrub_filter missing, stdio tool servers keep the full environment" >&2
    fi
  fi

  # Only write if there are actual servers configured
  local server_count
  server_count=$(echo "$merged" | jq '.mcpServers | length')
  if [ "$server_count" -gt 0 ]; then
    # Expand env var references (e.g. ${MASKIN_API_URL}, ${MASKIN_API_KEY})
    echo "$merged" | envsubst > "$mcp_config"
    MCP_CONFIG_FILE="$mcp_config"
    echo "[system] MCP servers configured ($server_count servers)"
  fi
}

# Write Claude OAuth credentials file if OAuth tokens are provided.
# Claude Code reads auth from ~/.claude/.credentials.json, not env vars.
# CLAUDE_OAUTH_REFRESH_TOKEN is normally unset: the platform refreshes at launch and
# hands the container an access token only, so refreshToken is written empty and
# the container can never spend (rotate) the workspace's stored refresh token.
setup_claude_credentials() {
  if [ -z "$CLAUDE_OAUTH_ACCESS_TOKEN" ]; then
    return
  fi

  local creds_dir="$HOME/.claude"
  mkdir -p "$creds_dir"

  local scopes="${CLAUDE_OAUTH_SCOPES:-[]}"
  local sub_type="${CLAUDE_OAUTH_SUBSCRIPTION_TYPE:-}"
  local expires_at="${CLAUDE_OAUTH_EXPIRES_AT:-0}"

  # Build the subscription/rateLimitTier fields
  local sub_fields=""
  if [ -n "$sub_type" ]; then
    sub_fields="\"subscriptionType\":\"$sub_type\","
  fi

  cat > "$creds_dir/.credentials.json" <<CREDS_EOF
{
  "claudeAiOauth": {
    "accessToken": "$CLAUDE_OAUTH_ACCESS_TOKEN",
    "refreshToken": "${CLAUDE_OAUTH_REFRESH_TOKEN:-}",
    "expiresAt": $expires_at,
    ${sub_fields}
    "scopes": $scopes
  }
}
CREDS_EOF

  echo "[system] Claude OAuth credentials written to $creds_dir/.credentials.json"
}

# Give git a committer identity up front so the agent never has to invent one.
# Nothing else in the image or the injected env sets user.name/user.email, so
# without this every session improvised its own address at commit time — which
# is how ~40 fabricated identities (agent@maskin.ai, dev@maskin.ai,
# developer@maskin.local, ...) ended up in the history. Anything at a domain we
# do not own is claimable: verifying such an address on a GitHub account
# retroactively credits its holder as a contributor here. maskin.ai in
# particular is registered to someone else. Pin it to a domain we control.
setup_git_identity() {
  git config --global user.name "$GIT_IDENTITY_NAME"
  git config --global user.email "$GIT_IDENTITY_EMAIL"

  echo "[system] git identity set to $GIT_IDENTITY_NAME <$GIT_IDENTITY_EMAIL>"
}

# Point git's github.com credential helper at our just-in-time token script
# instead of relying on GITHUB_TOKEN staying valid for the whole session.
# GitHub App installation tokens expire after exactly 1 hour, so a session
# running longer than that would otherwise start failing git push/fetch/clone
# partway through. Skipped entirely if no GitHub integration is configured
# (GITHUB_INTEGRATION_ID unset), same as the GITHUB_TOKEN injection it backs.
setup_github_credential_helper() {
  if [ -z "$GITHUB_INTEGRATION_ID" ]; then
    return
  fi

  # Reset any pre-existing helper chain for this host so ours is authoritative,
  # then add ours. An empty value clears the list per git-credential(1).
  git config --global credential."https://github.com".helper ""
  git config --global --add credential."https://github.com".helper "/agent-github-credential-helper.sh"
  # Make git send the repo path to the helper, so it can pick the install that
  # owns the repo (a session can carry one install per GitHub owner).
  git config --global credential."https://github.com".useHttpPath true

  echo "[system] GitHub credential helper configured for github.com"
}

# GitHub behind the Maskin proxy (mandates spec, task 11). The launcher names each install as
# owner=port in MASKIN_GITHUB_PROXY_INSTALLS. One loopback forwarder per install holds no GitHub
# token and forwards to Maskin, which mints the token and decides every write. Git's github.com
# URLs are rewritten per owner to that install's forwarder, so a session with two installs still
# pushes to the right one. No credential helper is needed: the forwarder carries the agent key.
# The rollback switch is the launcher's MASKIN_GITHUB_PROXY: when it is off, this is never
# called and the session runs the credential-helper path as before.
setup_github_proxy() {
  if [ -z "$MASKIN_GITHUB_PROXY_INSTALLS" ]; then
    return
  fi
  if [ ! -f /github-proxy-forwarder.cjs ]; then
    echo "[system] WARNING: GitHub proxy is on but the image has no forwarder; GitHub tools and git will fail until the agent image rebuilds" >&2
    return
  fi

  # The proxy replaces the helper's job: clear any chain an older configuration left behind.
  git config --global --unset-all credential."https://github.com".helper || true
  export GIT_TERMINAL_PROMPT=0

  for pair in $MASKIN_GITHUB_PROXY_INSTALLS; do
    owner="${pair%%=*}"
    port="${pair##*=}"
    case "$owner" in
      '' | *[!A-Za-z0-9-]*) echo "[system] WARNING: skipping malformed GitHub proxy install" >&2; continue ;;
    esac
    case "$port" in
      '' | *[!0-9]*) echo "[system] WARNING: skipping malformed GitHub proxy port" >&2; continue ;;
    esac
    node /github-proxy-forwarder.cjs --port "$port" --owner "$owner" &
    # Longest-prefix rewrite for this owner only, so two installs never share a port.
    git config --global url."http://127.0.0.1:${port}/git/${owner}/".insteadOf "https://github.com/${owner}/"
    git config --global credential."http://127.0.0.1:${port}".helper ""
  done
}

# Run the agent
run_agent() {
  # Agent output leaves the VM over HTTP: bind mounts from the microVM to the
  # host are not reliable in the current microsandbox version. output-stream.js
  # reads AGENT_SERVER_URL/SESSION_ID from the environment itself.
  #
  # Ship agent output to the agent-server via output-stream.js, which POSTs it
  # in bounded, acknowledged batches. It replaced a single long-lived chunked
  # upload (curl -T -) that could not survive microsandbox egress proxy: when
  # the proxy guest-side leg died the upload never EOFed and never errored, so
  # curl blocked in a write forever and the reconnect loop around it could not
  # run. The agent reply then never left the VM -- the user saw silence even
  # though the agent had answered (wedges of Aug 21-24), and with the reader
  # stalled the pipe eventually blocked the agent itself.
  #
  # The helper drains stdin unconditionally, so delivery can never apply
  # backpressure to the agent, and only forgets lines the server acks. With no
  # AGENT_SERVER_URL (the local Docker path) it just passes stdin to stdout.
  # See docker/agent-base/output-stream.js.
  # `exec` so that backgrounding this function yields the NODE pid, not the pid
  # of a wrapper subshell. That matters twice over: the drain reaper below
  # signals $! directly, and a wrapper would swallow the signal while node kept
  # running, orphaned and unreported. (Any trailing command here -- `|| true`
  # included -- suppresses bash's tail-call exec optimisation and reintroduces
  # exactly that wrapper, so do not add one.)
  #
  # Its non-zero exit no longer needs guarding: run_agent_logged reads the
  # session's status from the agent's own PID rather than from a pipeline, and
  # the only `wait` on this pid is already `|| true`. A log shipper that could
  # not deliver is a degraded session, not a failed agent.
  log_tee() {
    exec node /output-stream.js
  }

  # Run the agent with its output shipped through log_tee, WITHOUT gating the
  # agent's exit status on the output channel closing.
  #
  # The previous form was `agent 2>&1 | log_tee; AGENT_EXIT_CODE=${PIPESTATUS[0]}`.
  # A shell pipeline only returns once EVERY member exits, and log_tee exits on
  # EOF — which arrives only when the LAST holder of the pipe's write end closes
  # it. Any background process the agent spawned (a dev server, a database, a
  # watcher) inherits that fd and keeps it open after the agent itself is gone.
  # log_tee then never EOFs, the pipeline never returns, `AGENT_EXIT_CODE=` never
  # runs, and the EXIT trap never fires — so the session sat "running" until
  # SESSION_MAX_DURATION (8h) even though the agent had finished its work.
  # Session 5bd428eb (2026-09-08) wedged exactly this way after the agent started
  # the local devstack; ports 3000/5173/5432/8181/8333 were still relayed from
  # the VM with the agent long done. The same shape swallows the status when the
  # agent is SIGKILLed mid-pipeline (an OOM kill, session f6022f55 the same day).
  #
  # Waiting on the agent's own PID decouples the two: its status is available the
  # moment it exits, whatever else is still holding the fd. Draining is then
  # bounded separately, so a lingering holder costs LOG_DRAIN_GRACE_SECS rather
  # than hours.
  run_agent_logged() {
    local fifo
    # On the RAM-backed /tmp this FIFO is the single most damaging thing to lose:
    # it is the agent's entire stdout/stderr path (see the scratch-space block at
    # the top of this file). Create it on the big disk with everything else.
    fifo="$(mktemp -u "${TMPDIR:-/tmp}/agent-out.XXXXXX")"
    mkfifo "$fifo"

    log_tee < "$fifo" &
    local tee_pid=$!

    # `<&0` is REQUIRED, not redundant. With job control off -- which it is in
    # any non-interactive script -- the shell assigns /dev/null to the stdin of
    # a backgrounded command *unless stdin is explicitly redirected*. Without
    # `<&0` the agent would read EOF immediately instead of this function's
    # stdin, so `claude --input-format stream-json` would exit with no turn on
    # both interactive paths (remote: `< <(node /input-stream.js)` at the call
    # site; local Docker: ContainerManager.attachStdin). The explicit redirect
    # suppresses the substitution and the caller's stdin is inherited as
    # intended.
    "$@" > "$fifo" 2>&1 <&0 &
    local agent_pid=$!

    # `|| rc=$?` keeps `set -e` from aborting on a non-zero agent status; the
    # whole point here is to CAPTURE that status, not die on it.
    local rc=0
    wait "$agent_pid" || rc=$?
    AGENT_EXIT_CODE=$rc
    AGENT_EXIT_CODE_CAPTURED=1

    # Let the shipper finish delivering what the agent already wrote.
    #
    # Note this waits on DELIVERY, not on EOF: output-stream.js keeps retrying
    # an unacked backlog after stdin ends, and exits either when the server acks
    # it or when its own 300s budget expires and it posts a give-up marker. Both
    # of those are self-terminating, so on any path where the agent's output
    # channel actually closed, the reaper below never fires.
    #
    # It fires only when EOF never arrives at all -- a process the agent spawned
    # still holds the write end -- because that is the one case the shipper
    # cannot resolve itself. SIGTERM (not KILL) so its handler can report the
    # condition; KILL after a short margin in case that handler is itself stuck,
    # since the whole point here is to be bounded.
    ( sleep "$LOG_DRAIN_GRACE_SECS"
      echo "[system] output fd still held ${LOG_DRAIN_GRACE_SECS}s after the agent exited — reaping the log shipper; some output may be lost" >&2
      kill "$tee_pid" 2>/dev/null
      sleep 10
      kill -9 "$tee_pid" 2>/dev/null ) &
    local reaper_pid=$!
    wait "$tee_pid" 2>/dev/null || true
    kill "$reaper_pid" 2>/dev/null || true
    rm -f "$fifo"

    return 0
  }

  case "$RUNTIME" in
    claude-code)
      # The Claude login written by setup_claude_credentials also makes the CLI
      # load every connector on that Claude account (mcp__claude_ai_<name>__*).
      # The account has a "Maskin" connector, so each session listed the whole
      # Maskin tool set twice, next to the one injected as mcp__maskin__. Agents
      # get their tools from MCP_SERVERS_JSON / AGENT_MCP_JSON, never from the
      # account, so switch the account connectors off. A session can opt back in
      # with env_vars ENABLE_CLAUDEAI_MCP_SERVERS=true.
      export ENABLE_CLAUDEAI_MCP_SERVERS="${ENABLE_CLAUDEAI_MCP_SERVERS:-false}"
      local max_turns="${MAX_TURNS:-5000}"
      local mcp_args=()
      if [ -n "$MCP_CONFIG_FILE" ]; then
        mcp_args=(--mcp-config "$MCP_CONFIG_FILE")
      fi
      # Effort is set on the Claude-subscription and Maskin-funded routes
      # (apps/dev sets MASKIN_CLAUDE_EFFORT there). Other routes leave it unset
      # and keep the CLI default. Validated because the value is interpolated
      # into the CLI's arguments.
      local effort_args=()
      case "${MASKIN_CLAUDE_EFFORT:-}" in
        low|medium|high|xhigh|max) effort_args=(--effort "$MASKIN_CLAUDE_EFFORT") ;;
      esac
      # The Maskin-funded route cannot run the CLI's server-side WebSearch.
      local disallowed=""
      if [ "${MASKIN_DISABLE_WEB_SEARCH:-}" = "1" ]; then
        disallowed="WebSearch"
      fi
      # Lean context: Claude Code has a switch for its bundled skills
      # (CLAUDE_CODE_DISABLE_BUNDLED_SKILLS) that leaves workspace skills alone. Two
      # bundled skills survive it (design, doctor), so they are switched off by name
      # in settings. The built-in tools below are ones no agent here uses.
      local lean_args=()
      if lean_context_on; then
        export CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1
        disallowed="${disallowed:+$disallowed,}CronCreate,CronDelete,CronList,DesignSync,PushNotification,RemoteTrigger"
        lean_args=(--settings '{"skillOverrides":{"design":"off","doctor":"off"}}')
      fi
      local search_args=()
      if [ -n "$disallowed" ]; then
        search_args=(--disallowedTools="$disallowed")
      fi
      if [ "$INTERACTIVE" = "1" ]; then
        if [ -n "$AGENT_SERVER_URL" ]; then
          # Remote microsandbox path: stream user turns from the agent-server.
          # input-stream.js holds the connection and pipes NDJSON turns into
          # claude stdin via process substitution, so no Docker stdin attach
          # is needed. It replaced a curl reconnect loop that could not work:
          # these connections terminate on the HOST at microsandbox's egress
          # proxy, and when the proxy guest-side leg dies the host keeps
          # ACKing writes into a socket the guest never reads. Host-side the
          # socket looks perfect (Send-Q 0, bytes_sent == bytes_acked); in the
          # guest curl blocked forever on a half-open socket that never EOFs
          # and never errors, so the loop around it never ran and every turn
          # the human sent was silently destroyed (wedges of Aug 21-24).
          #
          # The helper fixes both halves: it re-dials when no byte arrives for
          # 90s (three missed server heartbeats), and it acks the seq of each
          # turn it consumed so the agent-server can redeliver anything a
          # blackholed write swallowed. See docker/agent-base/input-stream.js
          # and apps/agent-server/src/services/input-queue.ts.
          #
          # Its stdout IS claude stdin, so it carries only NDJSON turns;
          # status and errors go to stderr. It never exits on its own -- it
          # dies with the VM at teardown -- so claude stdin never sees EOF
          # mid-conversation.
          run_agent_logged claude -p \
            --input-format stream-json \
            --output-format stream-json \
            --verbose \
            --dangerously-skip-permissions \
            "${effort_args[@]}" \
            "${search_args[@]}" \
            "${lean_args[@]}" \
            "${mcp_args[@]}" \
            < <(node /input-stream.js)
        else
          # Local Docker path: stdin is attached by ContainerManager.attachStdin.
          run_agent_logged claude -p \
            --input-format stream-json \
            --output-format stream-json \
            --verbose \
            --dangerously-skip-permissions \
            "${effort_args[@]}" \
            "${search_args[@]}" \
            "${lean_args[@]}" \
            "${mcp_args[@]}"
        fi
      else
        run_agent_logged claude -p "$ACTION_PROMPT" \
          --print \
          --verbose \
          --output-format stream-json \
          --max-turns "$max_turns" \
          --dangerously-skip-permissions \
          "${effort_args[@]}" \
          "${search_args[@]}" \
          "${lean_args[@]}" \
          "${mcp_args[@]}"
      fi
      ;;
    codex)
      local approval_mode="${CODEX_APPROVAL_MODE:-full-auto}"
      run_agent_logged codex \
        --approval-mode "$approval_mode" \
        --prompt "$ACTION_PROMPT"
      ;;
    custom)
      if [ -z "$CUSTOM_COMMAND" ]; then
        echo "[error] CUSTOM_COMMAND is required for custom runtime" >&2
        exit 1
      fi
      # Reject shell metacharacters to prevent command injection
      if echo "$CUSTOM_COMMAND" | grep -qE '[;&|`$(){}<>*?!\\"'"'"']'; then
        echo "[error] CUSTOM_COMMAND contains forbidden shell characters" >&2
        exit 1
      fi
      # Split on whitespace into an array, then exec without a shell —
      # no word splitting surprises, no glob expansion, no interpolation.
      read -r -a custom_argv <<< "$CUSTOM_COMMAND"
      if [ "${#custom_argv[@]}" -eq 0 ]; then
        echo "[error] CUSTOM_COMMAND is empty after tokenization" >&2
        exit 1
      fi
      run_agent_logged "${custom_argv[@]}"
      ;;
  esac
}

# Hold the agent's start until the Maskin API answers, so a session that begins
# during an app deploy keeps its tool servers.
#
# Why: the integration tool servers (Slack, Resend, ...) are HTTP servers on the
# Maskin API. The CLI connects to every configured server once, at startup, waits
# about 30s, and then reports whatever has not answered as pending. A pending
# server is never retried and a running session cannot attach it later, so the
# tools stay missing for the whole session. On 14 Dec a session started 4s before
# a deploy finished (session 542e125b): Slack and Resend stayed pending for the
# full 5 minutes and an approved reply to a prospect waited.
#
# One cheap probe before the CLI starts closes that window. It only waits when the
# API is down; a healthy API answers the first probe and costs one request.
# MASKIN_API_WAIT_SECS (default 60) bounds the wait, 0 turns it off. On timeout
# the agent starts anyway: a session with some tools beats none.
wait_for_maskin_api() {
  # No tool servers configured, or no API to probe: nothing can be lost.
  if [ -z "$MCP_CONFIG_FILE" ] || [ -z "$MASKIN_API_URL" ]; then
    return 0
  fi
  local budget="${MASKIN_API_WAIT_SECS:-60}"
  case "$budget" in
    '' | *[!0-9]*) budget=60 ;;
  esac
  if [ "$budget" -eq 0 ]; then
    return 0
  fi

  local started now deadline
  started=$(date +%s)
  deadline=$(( started + budget ))
  while true; do
    if curl -s -f -m 3 -o /dev/null "${MASKIN_API_URL}/api/health" 2>/dev/null; then
      now=$(date +%s)
      if [ $(( now - started )) -ge 2 ]; then
        echo "[system] Maskin API answered after $(( now - started ))s, starting the agent with its tool servers"
      fi
      return 0
    fi
    now=$(date +%s)
    if [ "$now" -ge "$deadline" ]; then
      echo "[system] WARNING: Maskin API did not answer within ${budget}s, starting the agent anyway; tool servers on the API may be missing from this session" >&2
      return 0
    fi
    sleep 1
  done
}

echo "[system] Starting agent session: ${SESSION_ID:-unknown}"
echo "[system] Runtime: $RUNTIME"

log_mcp_guard_version
install_runtime
assert_skills_symlink
build_context
setup_mcps
setup_strip_images_proxy
add_tool_loader_server
setup_claude_credentials
setup_git_identity
setup_github_proxy
setup_github_credential_helper

wait_for_maskin_api
run_agent
