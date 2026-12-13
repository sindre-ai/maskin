import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitStatements } from '@maskin/db/migrate-utils'
import { describe, expect, it } from 'vitest'
import { type AgentAccess, effectiveLevel } from '../../lib/integrations/agent-access'
import { ACTION_GROUPS, effectiveGroupLevels } from '../../lib/integrations/tool-groups'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId, sql } from './global-setup'

const here = dirname(fileURLToPath(import.meta.url))
const drizzleDir = join(here, '..', '..', '..', '..', '..', 'packages', 'db', 'drizzle')

async function runSqlFile(relativePath: string) {
	const content = readFileSync(join(drizzleDir, relativePath), 'utf-8')
	await sql.begin(async (tx) => {
		for (const statement of splitStatements(content)) await tx.unsafe(statement)
	})
}

/** The old send kinds in each group, as the migration maps them. The kinds exist only in the migration. */
const KINDS: Record<string, Record<string, string[]>> = {
	gmail: { send: ['email'] },
	resend: { own_address_email: ['agent_email'] },
	'linkedin-unipile': {
		posts: ['linkedin_post', 'linkedin_post_edit'],
		comments: ['linkedin_comment', 'linkedin_comment_reply'],
		messages: ['linkedin_message', 'linkedin_inmail'],
		connection_requests: ['linkedin_connection_request'],
	},
	slack: { messages: ['slack_message'] },
}

const UP = '0183_send_settings_into_groups.sql'
const DOWN = 'down/0183_send_settings_into_groups_down.sql'

type Level = 'none' | 'read' | 'draft' | 'read_write'
type Mode = 'always_allow' | 'ask_first' | 'deny'
type Groups = Record<string, string> | null

/**
 * Migration 0183 folds the send settings into the access level and its action groups. The table
 * is gone once it ran, so each test first rolls back (which recreates the table), seeds the old
 * shape, and runs the migration forward again. The rule under test: the integration level of
 * every row stays as it is; per agent and group the lowest saved mode of the group's kinds becomes
 * the group level (deny Read, ask first Draft, always allow nothing); a group is only written when
 * it is below the level it sits in, so nothing ever opens.
 */

async function seed() {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent' })
	const other = await insertActor(db, { type: 'agent' })
	return { human, ws, agent, other }
}

async function integration(
	s: Awaited<ReturnType<typeof seed>>,
	provider: string,
	defaultAccess: Level = 'read',
) {
	const [row] = await sql<{ id: string }[]>`
		INSERT INTO integrations (workspace_id, provider, status, credentials, created_by, default_agent_access)
		VALUES (${s.ws.id}, ${provider}, 'active', 'x', ${s.human}, ${defaultAccess})
		RETURNING id`
	if (!row) throw new Error('integration was not inserted')
	return row.id
}

async function grant(
	s: Awaited<ReturnType<typeof seed>>,
	integrationId: string,
	actorId: string,
	access: Level,
) {
	await sql`
		INSERT INTO agent_grants (workspace_id, integration_id, actor_id, access)
		VALUES (${s.ws.id}, ${integrationId}, ${actorId}, ${access})`
}

async function setting(
	s: Awaited<ReturnType<typeof seed>>,
	agentId: string | null,
	kind: string,
	mode: Mode,
) {
	await sql`
		INSERT INTO send_permissions (workspace_id, agent_id, kind, mode)
		VALUES (${s.ws.id}, ${agentId}, ${kind}, ${mode})`
}

const rowOf = async (integrationId: string, actorId: string) => {
	const [row] = await sql<{ access: string; group_levels: Groups }[]>`
		SELECT access, group_levels FROM agent_grants
		WHERE integration_id = ${integrationId} AND actor_id = ${actorId}`
	return row ?? null
}
const levelOf = async (integrationId: string, actorId: string) =>
	(await rowOf(integrationId, actorId))?.access ?? null
const groupsOf = async (integrationId: string, actorId: string) =>
	(await rowOf(integrationId, actorId))?.group_levels ?? null
const defaultOf = async (integrationId: string) => {
	const [row] = await sql<{ default_agent_access: string; default_group_levels: Groups }[]>`
		SELECT default_agent_access, default_group_levels FROM integrations WHERE id = ${integrationId}`
	return row
}

/** Rolls back to the shape with the table, so a test can seed the old settings. */
const toOldShape = () => runSqlFile(DOWN)

describe('migration 0183_send_settings_into_groups (Integration)', () => {
	it('keeps every level and sets no group when nothing was saved, except own address email on Resend', async () => {
		const s = await seed()
		await toOldShape()
		const gmail = await integration(s, 'gmail')
		const resend = await integration(s, 'resend')
		const linkedin = await integration(s, 'linkedin-unipile')
		const slack = await integration(s, 'slack')
		for (const id of [gmail, resend, linkedin, slack]) await grant(s, id, s.agent.id, 'read_write')

		await runSqlFile(UP)

		for (const id of [gmail, resend, linkedin, slack]) {
			expect(await levelOf(id, s.agent.id)).toBe('read_write')
		}
		expect(await groupsOf(gmail, s.agent.id)).toBeNull()
		expect(await groupsOf(linkedin, s.agent.id)).toBeNull()
		expect(await groupsOf(slack, s.agent.id)).toBeNull()
		// An agent that never had a setting for emails from its own address was on ask first: it
		// stays Full on Resend and that one group is at Draft.
		expect(await groupsOf(resend, s.agent.id)).toEqual({ own_address_email: 'draft' })
	})

	it('d) saves group Full for an agent whose own row says always allow on Resend, so it ends on a saved Full', async () => {
		const s = await seed()
		await toOldShape()
		const resend = await integration(s, 'resend')
		await grant(s, resend, s.agent.id, 'read_write')
		await grant(s, resend, s.other.id, 'read_write')
		await setting(s, s.agent.id, 'agent_email', 'always_allow')

		await runSqlFile(UP)

		expect(await levelOf(resend, s.agent.id)).toBe('read_write')
		expect(await groupsOf(resend, s.agent.id)).toEqual({ own_address_email: 'read_write' })
		// It resolves to Full after the migration, and the agent with no saved row to Draft.
		const resolve = async (actorId: string) =>
			effectiveLevel(
				{
					provider: 'resend',
					keychain: false,
					saved: (await levelOf(resend, actorId)) as AgentAccess,
					groups: effectiveGroupLevels('resend', await groupsOf(resend, actorId)),
					chatAllowed: false,
					inPilot: false,
				},
				'resend_send_email',
			)
		expect(await resolve(s.agent.id)).toBe('read_write')
		expect(await levelOf(resend, s.other.id)).toBe('read_write')
		expect(await groupsOf(resend, s.other.id)).toEqual({ own_address_email: 'draft' })
		expect(await resolve(s.other.id)).toBe('draft')
	})

	it('saves group Full from a workspace default of always allow, on grants and the default, and never on Read', async () => {
		const s = await seed()
		await toOldShape()
		const resend = await integration(s, 'resend', 'read_write')
		await grant(s, resend, s.agent.id, 'read_write')
		await grant(s, resend, s.other.id, 'read')
		await setting(s, null, 'agent_email', 'always_allow')

		await runSqlFile(UP)

		expect(await groupsOf(resend, s.agent.id)).toEqual({ own_address_email: 'read_write' })
		expect(await levelOf(resend, s.other.id)).toBe('read')
		expect(await groupsOf(resend, s.other.id)).toBeNull()
		expect((await defaultOf(resend))?.default_group_levels).toEqual({
			own_address_email: 'read_write',
		})
	})

	it('saves nothing for an always allow on any other group', async () => {
		const s = await seed()
		await toOldShape()
		const gmail = await integration(s, 'gmail', 'read_write')
		await grant(s, gmail, s.agent.id, 'read_write')
		await setting(s, s.agent.id, 'email', 'always_allow')
		await setting(s, null, 'email', 'always_allow')

		await runSqlFile(UP)

		expect(await groupsOf(gmail, s.agent.id)).toBeNull()
		expect((await defaultOf(gmail))?.default_group_levels).toBeNull()
	})

	it('gives ask first the group level Draft and deny Read, the lowest kind of a group wins, and the level stays', async () => {
		const s = await seed()
		await toOldShape()
		const gmail = await integration(s, 'gmail')
		const linkedin = await integration(s, 'linkedin-unipile')
		const slack = await integration(s, 'slack')
		for (const id of [gmail, linkedin, slack]) await grant(s, id, s.agent.id, 'read_write')
		await setting(s, s.agent.id, 'email', 'ask_first')
		// Posts: one kind asks first and another is denied, so Read. Comments: ask first.
		await setting(s, s.agent.id, 'linkedin_post', 'ask_first')
		await setting(s, s.agent.id, 'linkedin_post_edit', 'deny')
		await setting(s, s.agent.id, 'linkedin_comment_reply', 'ask_first')
		await setting(s, s.agent.id, 'slack_message', 'deny')

		await runSqlFile(UP)

		for (const id of [gmail, linkedin, slack])
			expect(await levelOf(id, s.agent.id)).toBe('read_write')
		expect(await groupsOf(gmail, s.agent.id)).toEqual({ send: 'draft' })
		expect(await groupsOf(linkedin, s.agent.id)).toEqual({ posts: 'read', comments: 'draft' })
		expect(await groupsOf(slack, s.agent.id)).toEqual({ messages: 'read' })
	})

	it('copies the workspace default into the integration default and into a grant that has no row of its own', async () => {
		const s = await seed()
		await toOldShape()
		const gmail = await integration(s, 'gmail', 'read_write')
		await grant(s, gmail, s.agent.id, 'read_write')
		await setting(s, null, 'email', 'ask_first')

		await runSqlFile(UP)

		expect(await groupsOf(gmail, s.agent.id)).toEqual({ send: 'draft' })
		const def = await defaultOf(gmail)
		expect(def?.default_agent_access).toBe('read_write')
		expect(def?.default_group_levels).toEqual({ send: 'draft' })
	})

	it('gives an agent with its own row and no grant a grant of its own, so the default groups cannot move it', async () => {
		const s = await seed()
		await toOldShape()
		const gmail = await integration(s, 'gmail', 'read_write')
		await setting(s, null, 'email', 'ask_first')
		await setting(s, s.agent.id, 'email', 'always_allow')

		await runSqlFile(UP)

		expect((await defaultOf(gmail))?.default_group_levels).toEqual({ send: 'draft' })
		expect(await levelOf(gmail, s.agent.id)).toBe('read_write')
		expect(await groupsOf(gmail, s.agent.id)).toBeNull()
		expect(await levelOf(gmail, s.other.id)).toBeNull()
	})

	it('never opens a group above its level: Read, No access and a Read default get no Draft group', async () => {
		const s = await seed()
		await toOldShape()
		const gmail = await integration(s, 'gmail', 'read')
		await grant(s, gmail, s.agent.id, 'read')
		await grant(s, gmail, s.other.id, 'none')
		const slack = await integration(s, 'slack', 'draft')
		await grant(s, slack, s.agent.id, 'draft')
		await setting(s, null, 'email', 'ask_first')
		await setting(s, s.agent.id, 'slack_message', 'ask_first')

		await runSqlFile(UP)

		expect(await levelOf(gmail, s.agent.id)).toBe('read')
		expect(await groupsOf(gmail, s.agent.id)).toBeNull()
		expect(await levelOf(gmail, s.other.id)).toBe('none')
		expect(await groupsOf(gmail, s.other.id)).toBeNull()
		expect((await defaultOf(gmail))?.default_agent_access).toBe('read')
		expect((await defaultOf(gmail))?.default_group_levels).toBeNull()
		// At Draft, a group at Draft is the same thing: nothing to save.
		expect(await levelOf(slack, s.agent.id)).toBe('draft')
		expect(await groupsOf(slack, s.agent.id)).toBeNull()
	})

	it('leaves an integration of another provider alone', async () => {
		const s = await seed()
		await toOldShape()
		const linear = await integration(s, 'linear', 'read_write')
		await grant(s, linear, s.agent.id, 'read_write')
		await setting(s, s.agent.id, 'email', 'deny')

		await runSqlFile(UP)

		expect(await levelOf(linear, s.agent.id)).toBe('read_write')
		expect(await groupsOf(linear, s.agent.id)).toBeNull()
		expect((await defaultOf(linear))?.default_group_levels).toBeNull()
	})

	it('drops the table', async () => {
		await toOldShape()
		await runSqlFile(UP)
		const [row] = await sql<
			{ t: string | null }[]
		>`SELECT to_regclass('public.send_permissions')::text AS t`
		expect(row?.t).toBeNull()
	})

	it('for every agent and send tool, nothing opens and nothing already shut is taken further than the setting said', async () => {
		const s = await seed()
		await toOldShape()
		const providers = ['gmail', 'resend', 'linkedin-unipile', 'slack'] as const
		const levels: Level[] = ['none', 'read', 'draft', 'read_write']
		const modes: (Mode | 'none')[] = ['always_allow', 'ask_first', 'deny', 'none']
		const startingMode = (kind: string): Mode =>
			kind === 'agent_email' ? 'ask_first' : 'always_allow'
		// 0 refused, 1 waits for a person, 2 sends as given.
		const before = (level: Level, mode: Mode): number =>
			level !== 'read_write' && level !== 'draft'
				? 0
				: mode === 'deny'
					? 0
					: mode === 'ask_first'
						? 1
						: 2
		const after = (level: AgentAccess): number =>
			level === 'read_write' ? 2 : level === 'draft' ? 1 : 0

		const cases: { agent: string; provider: string; level: Level; mode: Mode | 'none' }[] = []
		const ids: Record<string, string> = {}
		for (const provider of providers) {
			ids[provider] = await integration(s, provider, 'read')
			for (const level of levels) {
				for (const mode of modes) {
					const agent = await insertActor(db, { type: 'agent' })
					await grant(s, ids[provider] as string, agent.id, level)
					if (mode !== 'none') {
						for (const kinds of Object.values(KINDS[provider] ?? {})) {
							for (const kind of kinds) await setting(s, agent.id, kind, mode)
						}
					}
					cases.push({ agent: agent.id, provider, level, mode })
				}
			}
		}

		await runSqlFile(UP)

		let compared = 0
		for (const c of cases) {
			const row = await rowOf(ids[c.provider] as string, c.agent)
			expect(row?.access).toBe(c.level)
			const groups = effectiveGroupLevels(c.provider, row?.group_levels)
			for (const group of ACTION_GROUPS[c.provider] ?? []) {
				const kinds = KINDS[c.provider]?.[group.key]
				if (!kinds) continue
				for (const tool of group.tools) {
					const level = effectiveLevel(
						{
							provider: c.provider,
							keychain: false,
							saved: row?.access as AgentAccess,
							groups,
							chatAllowed: false,
							inPilot: false,
						},
						tool,
					)
					// The mode the old code held for the group: the lowest over its kinds.
					const old = Math.min(
						...kinds.map((kind) =>
							before(c.level, c.mode === 'none' ? startingMode(kind) : c.mode),
						),
					)
					expect(
						after(level),
						`${c.provider} ${tool} at ${c.level}, mode ${c.mode}`,
					).toBeLessThanOrEqual(old)
					compared++
				}
			}
		}
		expect(compared).toBeGreaterThan(100)
	})

	it('rolls back to the table, from the groups: Draft ask first, Read deny, no group always allow', async () => {
		const s = await seed()
		await toOldShape()
		const gmail = await integration(s, 'gmail')
		const slack = await integration(s, 'slack')
		const linkedin = await integration(s, 'linkedin-unipile')
		const resend = await integration(s, 'resend')
		await runSqlFile(UP)
		const third = await insertActor(db, { type: 'agent' })
		await grant(s, resend, s.agent.id, 'read_write')
		await grant(s, resend, s.other.id, 'read_write')
		await grant(s, resend, third.id, 'read_write')
		await grant(s, gmail, s.agent.id, 'read_write')
		await sql`UPDATE agent_grants SET group_levels = ${sql.json({ own_address_email: 'read_write' })}
			WHERE integration_id = ${resend} AND actor_id = ${s.agent.id}`
		await sql`UPDATE agent_grants SET group_levels = ${sql.json({ own_address_email: 'draft' })}
			WHERE integration_id = ${resend} AND actor_id = ${s.other.id}`
		await grant(s, slack, s.agent.id, 'read_write')
		await grant(s, linkedin, s.agent.id, 'read_write')
		await sql`UPDATE agent_grants SET group_levels = ${sql.json({ send: 'draft' })}
			WHERE integration_id = ${gmail} AND actor_id = ${s.agent.id}`
		await sql`UPDATE agent_grants SET group_levels = ${sql.json({ posts: 'read', comments: 'draft' })}
			WHERE integration_id = ${linkedin} AND actor_id = ${s.agent.id}`

		await runSqlFile(DOWN)

		const rows = await sql<{ kind: string; mode: string }[]>`
			SELECT kind, mode FROM send_permissions WHERE agent_id = ${s.agent.id}`
		const modes = Object.fromEntries(rows.map((r) => [r.kind, r.mode]))
		expect(modes.email).toBe('ask_first')
		expect(modes.slack_message).toBe('always_allow')
		expect(modes.linkedin_post).toBe('deny')
		expect(modes.linkedin_post_edit).toBe('deny')
		expect(modes.linkedin_comment).toBe('ask_first')
		expect(modes.linkedin_message).toBe('always_allow')
		// Resend own address email: group Full is always allow, group Draft or no group is ask first.
		const resendModes = async (agentId: string) =>
			Object.fromEntries(
				(
					await sql<{ kind: string; mode: string }[]>`
						SELECT kind, mode FROM send_permissions WHERE agent_id = ${agentId}`
				).map((r) => [r.kind, r.mode]),
			)
		expect((await resendModes(s.agent.id)).agent_email).toBe('always_allow')
		expect((await resendModes(s.other.id)).agent_email).toBe('ask_first')
		expect((await resendModes(third.id)).agent_email).toBe('ask_first')
		// Levels were never touched.
		expect(await levelOf(gmail, s.agent.id)).toBe('read_write')

		// Leave the data as the other tests expect it.
		await runSqlFile(UP)
	})
})
