// After the shadow week: what would switching work items to enforce have stopped?
// Prints, per trigger pair and per cron, how many starts would have been coalesced, how many
// follow-ups would have replaced them, and any job that would have been dropped. Read only.
//
// Run:
//   DATABASE_URL=... pnpm --filter @maskin/dev exec tsx scripts/work-shadow-report.ts \
//     --workspace=<workspace id> [--days=7] [--json]
//
// Exit code 2 when enforce would be refused, so a check can use it.

import { pathToFileURL } from 'node:url'
import { createDb } from '@maskin/db'
import {
	SHADOW_REPORT_DEFAULT_DAYS,
	buildShadowReport,
	formatShadowReport,
} from '../src/services/work-shadow-report'

function readArgs(argv: string[]): { workspaceId: string; days: number; json: boolean } {
	const workspaceId = argv.find((a) => a.startsWith('--workspace='))?.slice('--workspace='.length)
	if (!workspaceId || !/^[0-9a-f-]{36}$/i.test(workspaceId)) {
		throw new Error('--workspace=<workspace id (uuid)> is required')
	}
	const daysArg = argv.find((a) => a.startsWith('--days='))?.slice('--days='.length)
	const days = daysArg === undefined ? SHADOW_REPORT_DEFAULT_DAYS : Number(daysArg)
	if (!Number.isFinite(days) || days <= 0 || days > 365) {
		throw new Error('--days must be a number between 1 and 365')
	}
	return { workspaceId, days, json: argv.includes('--json') }
}

async function main() {
	const url = process.env.DATABASE_URL
	if (!url) throw new Error('DATABASE_URL is required')
	const args = readArgs(process.argv.slice(2))
	const db = createDb(url)
	try {
		const report = await buildShadowReport(db, args.workspaceId, {
			since: new Date(Date.now() - args.days * 86_400_000),
		})
		console.log(args.json ? JSON.stringify(report, null, 2) : formatShadowReport(report))
		if (report.enforceBlockers.length > 0) process.exitCode = 2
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
