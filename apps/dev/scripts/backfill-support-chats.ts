// One-off: give every existing outside workspace its pair of support chats (the customer's copy and
// ours, see services/support-relay.ts). New workspaces get theirs when they are created; this covers
// the ones that already exist. Run it after the deploy that ships the creation hook, a dry run first.
//
// Run (dry run is the default and writes nothing):
//   DATABASE_URL=... POSTHOG_TEAM_WORKSPACE_ID=<our workspace id> \
//     pnpm --filter @maskin/dev exec tsx scripts/backfill-support-chats.ts \
//     [--workspace=<workspace id>] [--apply]
//
// Safe to re-run: a workspace that has a pair is skipped. Our copy stays out of the chat list until
// a message arrives, so making the pairs is quiet for everyone.

import { pathToFileURL } from 'node:url'
import { createDb } from '@maskin/db'
import { backfillSupportChatPairs } from '../src/services/support-relay'

function readArgs(argv: string[]): { apply: boolean; workspaceId?: string } {
	const workspaceArg = argv.find((a) => a.startsWith('--workspace='))
	const workspaceId = workspaceArg?.slice('--workspace='.length).toLowerCase()
	if (workspaceArg !== undefined && !/^[0-9a-f-]{36}$/.test(workspaceId ?? '')) {
		throw new Error('--workspace must be a workspace id (uuid)')
	}
	return { apply: argv.includes('--apply'), workspaceId }
}

async function main() {
	const url = process.env.DATABASE_URL
	if (!url) throw new Error('DATABASE_URL is required')
	if (!process.env.POSTHOG_TEAM_WORKSPACE_ID) {
		throw new Error('POSTHOG_TEAM_WORKSPACE_ID is required: it names our own workspace')
	}
	const args = readArgs(process.argv.slice(2))
	const db = createDb(url)
	const label = args.apply ? '' : '[dry run] '
	try {
		const c = await backfillSupportChatPairs(db, {
			...args,
			onWorkspace: (id, ok) => console.log(`${label}${ok ? 'pair ready' : 'no pair'}: ${id}`),
		})
		console.log(
			`${label}workspaces without a pair: ${c.missing}\n` +
				`${label}pairs made: ${c.made}\n` +
				`${label}failed: ${c.failed}`,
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
