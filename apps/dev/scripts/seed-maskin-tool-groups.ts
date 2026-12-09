// Seed which groups of Maskin's own tools each agent keeps (see packages/mcp tool-groups.ts).
//
// An agent keeps every group it called in the window (real Maskin tool calls in its session
// logs, not tool names that only appear in the start-up tool list or in search results) and
// every group whose tools are named in its prompt, its skills or its triggers' prompts, so a
// tool a scheduled run needs is kept even when the window did not see it. Loops are not read.
// The result is written to the agent's tools config as maskin_tool_groups. Agents that
// already have the list are left alone, so a re-run changes nothing, and nothing is read or
// written unless MASKIN_TOOL_GROUPS is switched on later: the list alone changes no session.
//
// Dry run by default: prints, per agent, the groups it would keep and the ones it would lose.
//
// Run:
//   DATABASE_URL=... pnpm --filter @maskin/dev exec tsx scripts/seed-maskin-tool-groups.ts
//   ... --apply                  write the lists
//   ... --days=30 --workspace=<uuid>
//   ... --min-sessions=20        agents with fewer sessions in the window are skipped (default 20)
//   ... --skip=<actor id>,<actor id>   agents to leave alone
//
// An agent that is skipped keeps no list, so it lists every tool. That covers agents too thin to
// judge (fewer than --min-sessions sessions in the window) and agents named in --skip.
//
// --workspace only narrows which logs are read, not which agents are seeded. Agents in other
// workspaces then have no usage and keep only the groups named in their prompts. Leave it off
// when applying.

import { pathToFileURL } from 'node:url'
import { type Database, createDb } from '@maskin/db'
import { actors, agentSkills, sessions, triggers, workspaceSkills } from '@maskin/db/schema'
import {
	TOOL_GROUP_NAMES,
	type ToolGroup,
	groupedToolNamesIn,
	groupsForToolNames,
} from '@maskin/mcp'
import { and, eq, gt, inArray, sql } from 'drizzle-orm'

export type SeedOptions = {
	apply: boolean
	days: number
	workspaceId?: string
	/** Agents with fewer sessions than this in the window are skipped. */
	minSessions: number
	/** Actor ids left alone. */
	skip: string[]
}

export const DEFAULT_MIN_SESSIONS = 20

/** Sessions whose logs are scanned in one query, so the (session, time) index serves it. */
const LOG_SESSION_BATCH = 50

export type SeedRow = {
	actorId: string
	name: string
	keeps: ToolGroup[]
	loses: ToolGroup[]
	written: boolean
}

export type SkippedRow = {
	actorId: string
	name: string
	reason: 'skip list' | 'too few sessions'
	sessions?: number
}

export type SeedResult = { rows: SeedRow[]; skipped: SkippedRow[] }

export async function seedMaskinToolGroups(db: Database, opts: SeedOptions): Promise<SeedResult> {
	const agents = await db
		.select({
			id: actors.id,
			name: actors.name,
			systemPrompt: actors.systemPrompt,
			tools: actors.tools,
		})
		.from(actors)
		.where(eq(actors.type, 'agent'))

	// Tool names called in the window for one agent. Only a tool call entry counts
	// ("name":"mcp__maskin__X", the stdout line is stored as raw JSON, so the quotes are not
	// escaped). A bare mention does not: the first log line of every session lists all tools, so a
	// bare match would make every agent look like it used all. One agent at a time, in batches of
	// sessions, so a high-volume agent does not time out one query over every log.
	const since = sql`now() - make_interval(days => ${opts.days}::int)`
	const sessionIdsOf = async (actorId: string) =>
		(
			await db
				.select({ id: sessions.id })
				.from(sessions)
				.where(
					and(
						eq(sessions.actorId, actorId),
						gt(sessions.createdAt, since),
						opts.workspaceId ? eq(sessions.workspaceId, opts.workspaceId) : undefined,
					),
				)
		).map((r) => r.id)
	const toolsCalledIn = async (sessionIds: string[]) => {
		const tools = new Set<string>()
		for (let i = 0; i < sessionIds.length; i += LOG_SESSION_BATCH) {
			const batch = sessionIds.slice(i, i + LOG_SESSION_BATCH)
			const found = await db.execute<{ tool: string }>(sql`
				select distinct m[1] as tool
				from session_logs l
				cross join lateral regexp_matches(l.content, '"name":"mcp__maskin__([a-z_]+)"', 'g') as m
				where l.stream = 'stdout'
					and l.content like '%"name":"mcp__maskin__%'
					and ${inArray(sql`l.session_id`, batch)}
			`)
			for (const row of found) tools.add(row.tool)
		}
		return tools
	}

	const rows: SeedRow[] = []
	const skipped: SkippedRow[] = []
	for (const agent of agents) {
		const current = (agent.tools ?? {}) as Record<string, unknown>
		if (Array.isArray(current.maskin_tool_groups)) continue

		if (opts.skip.includes(agent.id)) {
			skipped.push({ actorId: agent.id, name: agent.name, reason: 'skip list' })
			continue
		}
		const sessionIds = await sessionIdsOf(agent.id)
		if (sessionIds.length < opts.minSessions) {
			skipped.push({
				actorId: agent.id,
				name: agent.name,
				reason: 'too few sessions',
				sessions: sessionIds.length,
			})
			continue
		}

		const texts: string[] = [agent.systemPrompt ?? '']
		const skillRows = await db
			.select({ content: workspaceSkills.content })
			.from(agentSkills)
			.innerJoin(workspaceSkills, eq(workspaceSkills.id, agentSkills.workspaceSkillId))
			.where(eq(agentSkills.actorId, agent.id))
		texts.push(...skillRows.map((r) => r.content))
		const triggerRows = await db
			.select({ prompt: triggers.actionPrompt, config: triggers.config })
			.from(triggers)
			.where(eq(triggers.targetActorId, agent.id))
		texts.push(...triggerRows.map((r) => `${r.prompt} ${JSON.stringify(r.config)}`))

		const named = texts.flatMap((t) => groupedToolNamesIn(t))
		const keeps = groupsForToolNames([...(await toolsCalledIn(sessionIds)), ...named])
		const loses = TOOL_GROUP_NAMES.filter((g) => !keeps.includes(g))

		let written = false
		if (opts.apply) {
			// Re-checks that the list is still absent, so a racing writer is not overwritten.
			const updated = await db
				.update(actors)
				.set({
					tools: { ...current, mcpServers: current.mcpServers ?? {}, maskin_tool_groups: keeps },
				})
				.where(
					and(
						eq(actors.id, agent.id),
						sql`not (coalesce(${actors.tools}, '{}'::jsonb) ? 'maskin_tool_groups')`,
					),
				)
				.returning({ id: actors.id })
			written = updated.length > 0
		}
		rows.push({ actorId: agent.id, name: agent.name, keeps, loses, written })
	}
	return { rows, skipped }
}

function parseArgs(argv: string[]): SeedOptions {
	const flag = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1]
	const days = Number(flag('days') ?? 30)
	if (!Number.isFinite(days) || days <= 0) throw new Error('--days must be a positive number')
	const minSessions = Number(flag('min-sessions') ?? DEFAULT_MIN_SESSIONS)
	if (!Number.isFinite(minSessions) || minSessions < 0) {
		throw new Error('--min-sessions must be zero or a positive number')
	}
	const skip = (flag('skip') ?? '')
		.split(',')
		.map((id) => id.trim())
		.filter(Boolean)
	return {
		apply: argv.includes('--apply'),
		days,
		workspaceId: flag('workspace'),
		minSessions,
		skip,
	}
}

export async function main() {
	const databaseUrl = process.env.DATABASE_URL
	if (!databaseUrl) {
		console.error('DATABASE_URL is required.')
		process.exit(1)
	}
	const opts = parseArgs(process.argv.slice(2))
	const { rows, skipped } = await seedMaskinToolGroups(createDb(databaseUrl), opts)
	console.log(opts.apply ? 'APPLIED' : 'DRY RUN (nothing written, pass --apply to write)')
	for (const r of rows) {
		console.log(
			`${r.name} (${r.actorId}) keeps [${r.keeps.join(', ')}] loses [${r.loses.join(', ')}]${r.written ? ' written' : ''}`,
		)
	}
	console.log(`${rows.length} agents ${opts.apply ? 'seeded' : 'would be seeded'}`)
	for (const r of skipped) {
		console.log(
			`SKIPPED ${r.name} (${r.actorId}): ${r.reason}${r.sessions !== undefined ? ` (${r.sessions} sessions, minimum ${opts.minSessions})` : ''}`,
		)
	}
	const bySkipList = skipped.filter((r) => r.reason === 'skip list').length
	console.log(
		`${skipped.length} agents skipped, they keep no list: ${bySkipList} on the skip list, ${skipped.length - bySkipList} with fewer than ${opts.minSessions} sessions`,
	)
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
