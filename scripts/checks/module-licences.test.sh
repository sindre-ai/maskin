#!/usr/bin/env bash
# Self-test for module-licences.sh. Builds throwaway trees and checks the exit code.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
check="$here/module-licences.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

failures=0

# expect <pass|fail> <name> : runs the check on $tmp/$name
expect() {
	local want="$1" name="$2" got
	if bash "$check" "$tmp/$name" >/dev/null 2>&1; then got=pass; else got=fail; fi
	if [ "$got" = "$want" ]; then
		echo "ok   $name"
	else
		echo "FAIL $name (wanted $want, got $got)"
		failures=$((failures + 1))
	fi
}

mkdir -p "$tmp/no-modules"
expect pass no-modules

mkdir -p "$tmp/licensed/modules/mandat/src"
echo "Mandat: All Rights Reserved" >"$tmp/licensed/modules/mandat/LICENSE"
echo "x" >"$tmp/licensed/modules/mandat/src/a.ts"
expect pass licensed

mkdir -p "$tmp/missing/modules/mandat/src"
echo "x" >"$tmp/missing/modules/mandat/src/a.ts"
expect fail missing

mkdir -p "$tmp/empty-licence/modules/mandat"
: >"$tmp/empty-licence/modules/mandat/LICENSE"
expect fail empty-licence

mkdir -p "$tmp/one-of-two/modules/a" "$tmp/one-of-two/modules/b"
echo "a" >"$tmp/one-of-two/modules/a/LICENSE"
expect fail one-of-two

mkdir -p "$tmp/loose-file/modules/a"
echo "a" >"$tmp/loose-file/modules/a/LICENSE"
echo "x" >"$tmp/loose-file/modules/stray.ts"
expect fail loose-file

# A LICENSE only in a nested folder does not count for the module root.
mkdir -p "$tmp/nested/modules/a/sub"
echo "a" >"$tmp/nested/modules/a/sub/LICENSE"
expect fail nested

if [ "$failures" -ne 0 ]; then
	echo "$failures case(s) failed"
	exit 1
fi
echo "all cases passed"
