#!/usr/bin/env node
// CI gate: fail when a PR changes a file listed in .maskin/protected-paths.yml.
// Usage: check-protected-paths --repo <checkout of the BASE branch> --files <file with one changed path per line>
// The repo must be the base branch, never the PR head, or a PR could edit the list that judges it.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { findProtectedMatches, readProtectedPatterns } from '../dist/lib/protected-paths-check.js'

const { values } = parseArgs({
	args: process.argv.slice(2),
	options: { repo: { type: 'string' }, files: { type: 'string' } },
})

if (!values.files) {
	process.stderr.write('check-protected-paths: --files <path> is required\n')
	process.exit(2)
}

let patterns
try {
	patterns = readProtectedPatterns(path.resolve(values.repo ?? process.cwd()))
} catch (err) {
	process.stderr.write(
		`check-protected-paths: cannot read the protected path list, failing closed: ${err instanceof Error ? err.message : err}\n`,
	)
	process.exit(1)
}

const files = readFileSync(values.files, 'utf8')
	.split('\n')
	.map((l) => l.trim())
	.filter(Boolean)
const matches = findProtectedMatches(files, patterns)

if (matches.length === 0) {
	process.stdout.write(`check-protected-paths: ${files.length} changed files, none protected\n`)
	process.exit(0)
}

process.stderr.write(
	`check-protected-paths: this PR changes ${matches.length} protected file(s). A person must approve and merge it:\n`,
)
for (const m of matches) process.stderr.write(`  - ${m.file}  (matches ${m.pattern})\n`)
process.stderr.write('The list is .maskin/protected-paths.yml\n')
process.exit(1)
