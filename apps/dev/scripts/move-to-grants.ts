// Moves today's access levels, saved tool levels, chat allows and workspace rules into the one
// grants table, one workspace at a time. Prints the report first and writes nothing unless you pass
// --apply. A workspace that has moved is skipped, and the move is refused when any answer would come
// out looser, or when the grants table already has rows for the workspace.
//
// Run:
//   DATABASE_URL=... pnpm --filter @maskin/dev exec tsx scripts/move-to-grants.ts \
//     --workspace=<workspace id> [--out=<report.md>] [--apply]
//
// Without --apply it is a dry run: it reads and reports. After --apply the old tables are read-only
// for that workspace (see lib/mandates/grant-move.ts).

import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createDb } from '@maskin/db'
import { applyWorkspaceMove } from '../src/lib/mandates/grant-move'
import { buildMoveReport, renderMoveReport } from '../src/lib/mandates/grant-move-report'
import { isWorkspaceMoved } from '../src/lib/mandates/moved-marker'

function readArgs(argv: string[]) {
	const value = (name: string) =>
		argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
	const workspaceId = value('workspace')
	if (!workspaceId || !/^[0-9a-f-]{36}$/i.test(workspaceId)) {
		throw new Error('--workspace=<workspace id (uuid)> is required')
	}
	return { workspaceId, out: value('out'), apply: argv.includes('--apply') }
}

async function main() {
	const url = process.env.DATABASE_URL
	if (!url) throw new Error('DATABASE_URL is required')
	const args = readArgs(process.argv.slice(2))
	const db = createDb(url)
	try {
		if (await isWorkspaceMoved(db, args.workspaceId)) {
			console.log('This workspace has already moved. Nothing to do.')
			return
		}
		const report = await buildMoveReport(db, { workspaceId: args.workspaceId })
		const text = renderMoveReport(report)
		if (args.out) writeFileSync(args.out, text)
		console.log(text)
		if (!report.ok) throw new Error('Some answers would come out looser. Nothing was moved.')
		if (!args.apply) {
			console.log('\n[dry run] pass --apply to write these rows.')
			return
		}
		const result = await applyWorkspaceMove(db, { workspaceId: args.workspaceId })
		console.log(`\n${result.status}: ${result.written} rows written`)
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
