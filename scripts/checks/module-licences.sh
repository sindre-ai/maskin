#!/usr/bin/env bash
# Fails when a licensed module folder has no licence file.
#
# Everything in this repository is Apache-2.0 except modules/, where each module folder
# (modules/<name>/) carries its own LICENSE at its root. A file added under a module folder
# that has no LICENSE would silently fall under the Apache text, and that cannot be taken
# back once it is public. So:
#   - every directory directly under modules/ must hold a non-empty LICENSE file
#   - no loose file may sit directly under modules/ (it would belong to no module)
#
# Usage: scripts/checks/module-licences.sh [repo-root]   (default: the repo this script is in)
# Self-test: scripts/checks/module-licences.test.sh
set -euo pipefail

root="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
modules="$root/modules"

if [ ! -d "$modules" ]; then
	echo "No modules/ folder, nothing to check."
	exit 0
fi

fail=0
found=0

for entry in "$modules"/* "$modules"/.[!.]*; do
	[ -e "$entry" ] || continue
	name="$(basename "$entry")"
	if [ ! -d "$entry" ]; then
		echo "FAIL: modules/$name is a file outside any module folder. Put it in modules/<module>/ with that module's LICENSE."
		fail=1
		continue
	fi
	found=$((found + 1))
	if [ ! -s "$entry/LICENSE" ]; then
		echo "FAIL: modules/$name has no LICENSE file (or it is empty). Add modules/$name/LICENSE before any other file lands there."
		fail=1
	fi
done

if [ "$fail" -ne 0 ]; then
	exit 1
fi

echo "OK: $found module folder(s) under modules/, each with a LICENSE."
