import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { findProtectedMatches, readProtectedPatterns } from '../lib/protected-paths-check.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../../../..')

describe('protected paths check against the real list', () => {
	const patterns = readProtectedPatterns(repoRoot)

	it('flags agent rule files at any depth', () => {
		const hits = findProtectedMatches(
			[
				'CLAUDE.md',
				'apps/web/CLAUDE.md',
				'.claude/rules/feature-flags.md',
				'apps/dev/.claude/x.md',
			],
			patterns,
		)
		expect(hits.map((h) => h.file)).toEqual([
			'CLAUDE.md',
			'apps/web/CLAUDE.md',
			'.claude/rules/feature-flags.md',
			'apps/dev/.claude/x.md',
		])
	})

	it('flags CI workflows, migrations and the list itself', () => {
		const hits = findProtectedMatches(
			['.github/workflows/ci.yml', 'packages/db/drizzle/0001_x.sql', '.maskin/protected-paths.yml'],
			patterns,
		)
		expect(hits).toHaveLength(3)
	})

	it('passes a PR that only touches app code', () => {
		expect(
			findProtectedMatches(
				['apps/dev/src/routes/items.ts', 'apps/web/src/app.tsx', 'README.md'],
				patterns,
			),
		).toEqual([])
	})

	it('reports each file once with the pattern that matched', () => {
		expect(findProtectedMatches(['CLAUDE.md', 'CLAUDE.md'], patterns)).toEqual([
			{ file: 'CLAUDE.md', pattern: '**/CLAUDE.md' },
		])
	})
})

describe('readProtectedPatterns fails closed', () => {
	const tmp = () => mkdtempSync(path.join(tmpdir(), 'protected-paths-'))

	it('throws when the file is missing', () => {
		expect(() => readProtectedPatterns(tmp())).toThrow()
	})

	it('throws when the list is empty', () => {
		const dir = tmp()
		mkdirSync(path.join(dir, '.maskin'))
		writeFileSync(path.join(dir, '.maskin/protected-paths.yml'), 'protected_paths: []\n')
		expect(() => readProtectedPatterns(dir)).toThrow(/no protected paths/)
	})

	it('throws when the file is not valid', () => {
		const dir = tmp()
		mkdirSync(path.join(dir, '.maskin'))
		writeFileSync(path.join(dir, '.maskin/protected-paths.yml'), 'protected_paths: 5\n')
		expect(() => readProtectedPatterns(dir)).toThrow()
	})
})
