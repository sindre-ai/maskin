// Seed the GitHub action groups for the pipeline agents at the level they have today.
//
// A GitHub tool follows the access row's level unless the row sets its group. Once GitHub writes
// reach the gate (the mandates bet, task 11), a write in no set group asks. So a pipeline agent
// that pushes and merges today needs its groups saved at Full first, or its next push would stall.
// This writes them: for each named agent with its own GitHub grant at Full and no groups yet, every
// GitHub group is saved at Full, which is what the agent already has. Nothing tightens and nothing
// opens. A row at any other level, a row that already has groups, and an agent with no row of its
// own (it follows the workspace default) are left alone and reported.
//
// Dry run by default: prints what it would write and what it skipped, and why.
//
// Run:
//   DATABASE_URL=... pnpm --filter @maskin/dev exec tsx scripts/seed-github-tool-groups.ts
//   ... --apply
//   ... --workspace=<uuid> --agents="Developer,Code Reviewer,CTO,Infra & DevOps"

import { pathToFileURL } from 'node:url'
import { type Database, createDb } from '@maskin/db'
import { type GroupLevels, actors, agentGrants, integrations } from '@maskin/db/schema'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { groupsOf } from '../src/lib/integrations/tool-groups'

/** The agents that push, review, merge and deploy through GitHub. */
export const PIPELINE_AGENTS = ['Developer', 'Code Reviewer', 'CTO', 'Infra & DevOps'] as const

export type SeedOptions = { apply: boolean; workspaceId?: string; agents?: readonly string[] }

export type SeedRow = {
	workspaceId: string
	actorId: string
	name: string
	integrationId: string
	/** What the row did: written, or why it was left alone. */
	result: 'written' | 'would_write' | 'not_full' | 'groups_already_set'
}

/** Every GitHub group at Full: the level a pipeline agent on a Full row has today. */
const fullGroups = (): GroupLevels =>
	Object.fromEntries(groupsOf('github').map((g) => [g.key, 'read_write' as const]))

export async function seedGithubToolGroups(db: Database, opts: SeedOptions): Promise<SeedRow[]> {
	const names = [...(opts.agents ?? PIPELINE_AGENTS)]
	if (names.length === 0) return []
	const rows = await db
		.select({
			grantId: agentGrants.id,
			workspaceId: agentGrants.workspaceId,
			integrationId: agentGrants.integrationId,
			actorId: agentGrants.actorId,
			name: actors.name,
			access: agentGrants.access,
			groupLevels: agentGrants.groupLevels,
		})
		.from(agentGrants)
		.innerJoin(integrations, eq(integrations.id, agentGrants.integrationId))
		.innerJoin(actors, eq(actors.id, agentGrants.actorId))
		.where(
			and(
				eq(integrations.provider, 'github'),
				eq(actors.type, 'agent'),
				inArray(actors.name, names),
				opts.workspaceId ? eq(agentGrants.workspaceId, opts.workspaceId) : undefined,
			),
		)

	const out: SeedRow[] = []
	for (const r of rows) {
		const base = {
			workspaceId: r.workspaceId,
			actorId: r.actorId,
			name: r.name,
			integrationId: r.integrationId,
		}
		if (r.access !== 'read_write') {
			out.push({ ...base, result: 'not_full' })
			continue
		}
		if (r.groupLevels && Object.keys(r.groupLevels).length > 0) {
			out.push({ ...base, result: 'groups_already_set' })
			continue
		}
		if (!opts.apply) {
			out.push({ ...base, result: 'would_write' })
			continue
		}
		// Only a row with no groups and still at Full, so a re-run or a person's edit in between
		// is never overwritten.
		const updated = await db
			.update(agentGrants)
			.set({ groupLevels: fullGroups() })
			.where(
				and(
					eq(agentGrants.id, r.grantId),
					eq(agentGrants.access, 'read_write'),
					isNull(agentGrants.groupLevels),
				),
			)
			.returning({ id: agentGrants.id })
		out.push({ ...base, result: updated.length > 0 ? 'written' : 'groups_already_set' })
	}
	return out
}

function parseArgs(argv: string[]): SeedOptions {
	const flag = (name: string) =>
		argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
	const agents = flag('agents')
	return {
		apply: argv.includes('--apply'),
		workspaceId: flag('workspace'),
		agents: agents
			? agents
					.split(',')
					.map((a) => a.trim())
					.filter(Boolean)
			: undefined,
	}
}

export async function main() {
	const databaseUrl = process.env.DATABASE_URL
	if (!databaseUrl) {
		console.error('DATABASE_URL is required.')
		process.exit(1)
	}
	const opts = parseArgs(process.argv.slice(2))
	const rows = await seedGithubToolGroups(createDb(databaseUrl), opts)
	console.log(opts.apply ? 'APPLIED' : 'DRY RUN (nothing written, pass --apply to write)')
	for (const r of rows) {
		console.log(
			`${r.name} (${r.actorId}) in ${r.workspaceId}, integration ${r.integrationId}: ${r.result}`,
		)
	}
	console.log(`${rows.length} GitHub grants read`)
	process.exit(0)
}

const invokedDirectly =
	typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.stack || err.message : err)
		process.exit(1)
	})
}
