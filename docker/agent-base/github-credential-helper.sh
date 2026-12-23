#!/bin/sh
# Git credential helper for github.com. Answers git with the GitHub token the
# session already holds, so git push/fetch/clone work without the token being
# minted inside the container.
#
# It used to mint a fresh GitHub App installation token on every invocation via
# the Maskin API's just-in-time token route. That route now refuses agent
# callers, because the token must never enter the container (mandates spec,
# task 11): a Maskin-side proxy will hold it and front git. Until that proxy
# lands, the launch token is what a session has. GitHub App installation tokens
# expire after exactly 1 hour with no refresh token, so a 401 late in a long
# session is expected until the proxy ships.
#
# Configured as credential.helper for https://github.com in agent-run.sh's
# setup_github_credential_helper, together with credential.useHttpPath so git
# also sends the repo path. Git invokes this as `github-credential-helper.sh
# get` and feeds protocol/host/path on stdin; we only handle `get` and answer
# with a token, exiting 0 on every path so git never sees a crash. With no
# token it says so once on stderr and answers nothing.
#
# A session can carry several GitHub installs (one per owner). The launcher puts
# one token per install in the environment as GITHUB_TOKEN_<OWNER>, where OWNER
# is the owner login uppercased with anything outside A-Z0-9 turned into _ (so
# sindre-ai is GITHUB_TOKEN_SINDRE_AI). The owner of the repo in the path picks
# the token; an owner with no entry, or no path at all, falls back to the bare
# GITHUB_TOKEN (the first install).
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

if [ "$action" != "get" ]; then
  exit 0
fi

# owner/name from the path git sent ("owner/name.git" or "owner/name"); only
# accepted when it is exactly two clean segments.
path_repo=$(printf '%s' "$path" | sed 's|\.git$||')
case "$path_repo" in
  */*/* | */ | /* | *[!A-Za-z0-9._/-]*) path_repo="" ;;
  */*) ;;
  *) path_repo="" ;;
esac

token=""
if [ -n "$path_repo" ]; then
  # Same transform as githubOwnerLoginToEnvKey in packages/shared, so the name
  # matches the variable the session launcher writes.
  owner=$(printf '%s' "${path_repo%%/*}" | tr 'A-Z' 'a-z')
  env_key=$(printf '%s' "$owner" | tr 'a-z' 'A-Z' | sed 's/[^A-Z0-9]/_/g')
  token=$(printenv "GITHUB_TOKEN_${env_key}") || token=""
fi
if [ -z "$token" ]; then
  token="${GITHUB_TOKEN:-}"
fi

if [ -z "$token" ]; then
  echo "[system] GitHub credential helper: this session has no token for ${path_repo:-github.com}; git will fail" >&2
  exit 0
fi

printf 'username=x-access-token\npassword=%s\n' "$token"
