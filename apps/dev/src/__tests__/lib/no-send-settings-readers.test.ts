import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..', '..')

/**
 * The send settings (table send_permissions, always allow / ask first / deny per kind) were
 * folded into the access level by migration 0183. What an agent may send is decided by its level
 * on the integration and nothing else. This keeps it that way: no source file outside the
 * migrations may name the old table, its helpers, or its kinds and modes.
 */

const SKIP_DIRS = new Set([
	'node_modules',
	'dist',
	'.git',
	'.turbo',
	'__tests__',
	'drizzle',
	'Generated',
])
const SOURCE_ROOTS = [
	'apps/dev/src',
	'apps/web/src',
	'packages/shared/src',
	'packages/db/src',
	'packages/mcp/src',
	'packages/auth/src',
]
const FORBIDDEN = [
	/send_permissions/,
	/sendPermissions/,
	/send-permissions/,
	/SEND_PERMISSION/,
	/SendPermission/,
	/STARTING_SEND_MODES/,
	/resolveSendMode/,
	/resolveAgentSendModes/,
	/loadSendSettings/,
	/buildSendModeNote/,
]

function sourceFiles(dir: string): string[] {
	const out: string[] = []
	for (const name of readdirSync(dir)) {
		if (SKIP_DIRS.has(name)) continue
		const full = join(dir, name)
		if (statSync(full).isDirectory()) out.push(...sourceFiles(full))
		else if (/\.(ts|tsx)$/.test(name)) out.push(full)
	}
	return out
}

describe('the send settings are gone', () => {
	it('no source file reads or names the old table, its helpers or its kinds', () => {
		const hits: string[] = []
		for (const root of SOURCE_ROOTS) {
			for (const file of sourceFiles(join(repoRoot, root))) {
				const text = readFileSync(file, 'utf-8')
				for (const pattern of FORBIDDEN) {
					if (pattern.test(text)) hits.push(`${relative(repoRoot, file)}: ${pattern}`)
				}
			}
		}
		expect(hits).toEqual([])
	})

	it('the old route is not mounted', () => {
		const factory = readFileSync(join(repoRoot, 'apps/dev/src/app-factory.ts'), 'utf-8')
		expect(factory).not.toContain('/api/send-permissions')
	})
})
