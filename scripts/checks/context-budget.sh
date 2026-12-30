#!/usr/bin/env bash
# Caps the instruction files every coding agent loads at session start: AGENTS.md, CLAUDE.md and
# the .claude/rules files without `paths:` frontmatter. Each byte is paid for on every request.
set -euo pipefail
cd "${1:-.}"

limit=${CONTEXT_BUDGET_BYTES:-34000}
total=0
report=''
for f in AGENTS.md CLAUDE.md .claude/rules/*.md; do
	[ -f "$f" ] || continue
	# Scoped rules load only when a matching file is touched.
	if awk 'NR == 1 && $0 != "---" { exit 1 } NR > 1 && $0 == "---" { exit 1 } /^paths:/ { found = 1; exit 0 } END { exit !found }' "$f"; then
		continue
	fi
	size=$(wc -c <"$f" | tr -d ' ')
	total=$((total + size))
	report+="$(printf '%7d  %s' "$size" "$f")"$'\n'
done

printf '%s' "$report" | sort -rn
echo "Startup instructions: $total bytes (limit $limit)"
if [ "$total" -gt "$limit" ]; then
	echo "Over the limit. Move detail into docs/ with a one-line pointer, or give the rule a 'paths:' scope." >&2
	exit 1
fi
