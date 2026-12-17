import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { ProtectedPathsFileSchema } from '../types.js'
import { globMatch } from './match.js'

export interface ProtectedPathMatch {
	file: string
	pattern: string
}

/**
 * Reads the protected globs from `.maskin/protected-paths.yml`. Fails closed:
 * a missing, unreadable, invalid or empty file throws, so the CI check goes red
 * instead of passing every PR because nothing was left to match.
 */
export function readProtectedPatterns(repoRoot: string): string[] {
	const file = path.join(repoRoot, '.maskin/protected-paths.yml')
	const patterns = ProtectedPathsFileSchema.parse(
		parseYaml(readFileSync(file, 'utf8')),
	).protected_paths
	if (patterns.length === 0) throw new Error('.maskin/protected-paths.yml lists no protected paths')
	return patterns
}

/** Every changed file that matches a protected glob, with the first glob that matched it. */
export function findProtectedMatches(files: string[], patterns: string[]): ProtectedPathMatch[] {
	const matches: ProtectedPathMatch[] = []
	for (const file of new Set(files)) {
		const pattern = patterns.find((p) => globMatch(p, file))
		if (pattern !== undefined) matches.push({ file, pattern })
	}
	return matches
}
