#!/bin/sh
# Git credential helper for github.com. Mints a fresh GitHub App installation
# token on every invocation via the Maskin API's just-in-time token route,
# instead of relying on a value baked into the container's env once at
# session launch. GitHub App installation tokens expire after exactly 1 hour
# with no refresh token, so any session running past that mark would
# otherwise start failing git push/fetch/clone silently.
#
# Configured as credential.helper for https://github.com in agent-run.sh's
# setup_github_credential_helper, together with credential.useHttpPath so git
# also sends the repo path. Git invokes this as `github-credential-helper.sh
# get` and feeds protocol/host/path on stdin; we only handle `get` and answer
# with a fresh token, exiting quietly (no output) on any failure so git falls
# back to its normal (unauthenticated / prompt) behavior instead of crashing.
#
# A session can carry several GitHub installs (one per owner). The owner of the
# repo in the path picks the install: GITHUB_INTEGRATION_IDS maps lowercase owner
# login to integration id. An owner with no entry, or no path at all, falls back
# to GITHUB_INTEGRATION_ID (the first install) and GITHUB_REPO, as before.
set -eu

action="${1:-}"

# Git feeds key=value pairs on stdin for every action; read them even when
# we're not going to answer, so git doesn't see a broken pipe.
path=""
while IFS= read -r line; do
  case "$line" in
    path=*) path="${line#path=}" ;;
  esac
done

if [ "$action" != "get" ] || [ -z "${GITHUB_INTEGRATION_ID:-}" ]; then
  exit 0
fi

integration_id="$GITHUB_INTEGRATION_ID"
# owner/name from the path git sent ("owner/name.git" or "owner/name"); only
# accepted when it is exactly two clean segments.
path_repo=$(printf '%s' "$path" | sed 's|\.git$||')
case "$path_repo" in
  */*/* | */ | /* | *[!A-Za-z0-9._/-]*) path_repo="" ;;
  */*) ;;
  *) path_repo="" ;;
esac

repo_for_query="${GITHUB_REPO:-}"
if [ -n "$path_repo" ] && [ -n "${GITHUB_INTEGRATION_IDS:-}" ]; then
  owner=$(printf '%s' "${path_repo%%/*}" | tr 'A-Z' 'a-z')
  match=$(printf '%s' "$GITHUB_INTEGRATION_IDS" | jq -r --arg o "$owner" '.[$o] // empty' 2>/dev/null) || match=""
  case "$match" in
    "" | *[!A-Za-z0-9-]*) ;;
    *)
      # This owner's own install: hint the API with the repo being pushed to.
      integration_id="$match"
      repo_for_query="$path_repo"
      ;;
  esac
fi

# Pass ?repo=owner/name when we have one, so the API can re-discover the
# installation id if the App was reinstalled mid-session. Falls through cleanly
# when unset: URL stays unchanged and the API answers off the cached install id.
query=""
if [ -n "$repo_for_query" ]; then
  # owner/name only: the API layer re-validates against a strict allowlist
  # regex, but keep the shell side lean too. urlencode the slash.
  encoded=$(printf '%s' "$repo_for_query" | sed 's|/|%2F|g')
  query="?repo=${encoded}"
fi

token=$(curl -sf \
  -H "Authorization: Bearer ${MASKIN_API_KEY}" \
  -H "X-Workspace-Id: ${MASKIN_WORKSPACE_ID}" \
  "${MASKIN_API_URL}/api/integrations/${integration_id}/github-token${query}" \
  | jq -r '.token // empty') || exit 0

if [ -z "$token" ]; then
  exit 0
fi

printf 'username=x-access-token\npassword=%s\n' "$token"
