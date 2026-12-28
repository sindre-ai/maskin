// Before enforce: set dedup_scope = 'trigger' on every enabled event trigger that shares an agent
// with a sibling on the same transition (same agent, entity type, action, from and to status), so
// two different jobs for one agent do not merge into one run. Safe to re-run: triggers already on
// 'trigger' are left alone.
//
// Run:
//   DATABASE_URL=... pnpm --filter @maskin/dev exec tsx scripts/set-trigger-dedup-scope.ts \
//     [--workspace=<workspace id>] [--dry-run]
//
// --dry-run prints each trigger that would change and writes nothing. Run it first and read it.
// --workspace limits the run to one workspace.

import { pathToFileURL } from 'node:url'
import { createDb } from '@maskin/db'
import { applyTriggerDedupScope } from '../src/services/trigger-dedup-scope'

function readArgs(argv: string[]): { dryRun: boolean; workspaceId?: string } {
	const workspaceArg = argv.find((a) => a.startsWith('--workspace='))
	const workspaceId = workspaceArg?.slice('--workspace='.length)
	if (workspaceArg !== undefined && !/^[0-9a-f-]{36}$/i.test(workspaceId ?? '')) {
		throw new Error('--workspace must be a workspace id (uuid)')
	}
	return { dryRun: argv.includes('--dry-run'), workspaceId }
}

async function main() {
	const url = process.env.DATABASE_URL
	if (!url) throw new Error('DATABASE_URL is required')
	const args = readArgs(process.argv.slice(2))
	const db = createDb(url)
	try {
		const { changes, applied } = await applyTriggerDedupScope(db, args)
		const prefix = args.dryRun ? '[dry run] ' : ''
		for (const c of changes) {
			console.log(
				`${prefix}${c.workspaceId} trigger ${c.triggerId} "${c.name}" agent ${c.targetActorId} ` +
					`on ${c.transition}: dedup_scope ${c.from ?? 'NULL'} -> trigger`,
			)
		}
		console.log(
			`${prefix}${changes.length} triggers ${args.dryRun ? 'to change' : 'matched'}, ${applied} updated`,
		)
	} finally {
		await db.$client.end()
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	main().catch((err) => {
		console.error(err)
		process.exit(1)
	})
}
