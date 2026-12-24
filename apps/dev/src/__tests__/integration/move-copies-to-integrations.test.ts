import { events, actors, agentGrants, integrations, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import { encrypt } from '../../lib/crypto'
import { moveCopiesOntoIntegrations } from '../../lib/integrations/move-copies-to-integrations'
import { insertActor, insertAgentGrant, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

beforeAll(() => {
	process.env.INTEGRATION_ENCRYPTION_KEY ??= 'a'.repeat(64)
})

const POSTHOG_SECRET = 'ph-live-secret-value-0123456789'
const OTHER_SECRET = 'ghp_a_personal_token_that_matches_nothing'

async function addAgent(wsId: string, name: string, mcpServers: Record<string, unknown>) {
	const agent = await insertActor(db, { type: 'agent', name, tools: { mcpServers } })
	await db.insert(workspaceMembers).values({ workspaceId: wsId, actorId: agent.id, role: 'member' })
	return agent
}

async function serversOf(agentId: string): Promise<string[]> {
	const [row] = await db.select().from(actors).where(eq(actors.id, agentId))
	return Object.keys((row?.tools as { mcpServers: object }).mcpServers).sort()
}

async function setup() {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human, {
		enterpriseGranted: true,
		settings: { llm_keys: { anthropic: 'sk-ant-test' } },
	})
	const [github] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'github',
			status: 'active',
			externalId: '4242',
			displayName: 'GitHub Acme',
			config: { owner_login: 'acme' },
			credentials: encrypt(JSON.stringify({ installationId: '4242' })),
			createdBy: human,
		})
		.returning()
	const [posthog] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'posthog',
			status: 'active',
			displayName: 'PostHog',
			credentials: encrypt(JSON.stringify({ accessToken: POSTHOG_SECRET })),
			createdBy: human,
		})
		.returning()
	const githubCopy = {
		type: 'stdio',
		command: 'github-mcp-server',
		args: ['stdio'],
		env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN_ACME}' },
	}
	const bareCopy = {
		...githubCopy,
		env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN}' },
	}
	const personalCopy = {
		...githubCopy,
		env: { GITHUB_PERSONAL_ACCESS_TOKEN: OTHER_SECRET },
	}
	const posthogCopy = {
		type: 'http',
		url: 'https://mcp.posthog.com/mcp',
		headers: { Authorization: `Bearer ${POSTHOG_SECRET}` },
	}
	const custom = { type: 'http', url: 'https://tools.example.com/mcp', headers: { 'X-Key': 'k1' } }
	const maskin = { type: 'http', url: '${MASKIN_API_URL}/mcp' }

	const byReference = await addAgent(ws.id, 'By reference', { 'github-acme': githubCopy, maskin })
	const bare = await addAgent(ws.id, 'Bare variable', { github: bareCopy })
	const unmatched = await addAgent(ws.id, 'Unmatched', { 'github-other': personalCopy })
	const sameSecret = await addAgent(ws.id, 'Same secret', { posthog: posthogCopy })
	const handMade = await addAgent(ws.id, 'Hand made', { docs: custom })
	const narrower = await addAgent(ws.id, 'Narrower grant', { 'github-acme': githubCopy })
	await insertAgentGrant(db, {
		workspaceId: ws.id,
		integrationId: github.id,
		actorId: narrower.id,
		access: 'read',
	})
	return { ws, github, posthog, byReference, bare, unmatched, sameSecret, handMade, narrower }
}

describe('Moving copies of a connected integration onto grants (Integration)', () => {
	it('plans without changing anything unless told to apply', async () => {
		const s = await setup()
		const result = await moveCopiesOntoIntegrations(db, { apply: false })
		expect(result.apply).toBe(false)
		expect(result.moved).toBeGreaterThanOrEqual(3)
		expect(await serversOf(s.byReference.id)).toEqual(['github-acme', 'maskin'])
		const grants = await db.select().from(agentGrants).where(eq(agentGrants.workspaceId, s.ws.id))
		expect(grants.map((g) => g.actorId)).toEqual([s.narrower.id])
	})

	it('moves matching copies to grants, keeps the rest, and a second run changes nothing', async () => {
		const s = await setup()
		await moveCopiesOntoIntegrations(db, { apply: true })

		// Same installation by reference, and the bare variable (the oldest installation).
		expect(await serversOf(s.byReference.id)).toEqual(['maskin'])
		expect(await serversOf(s.bare.id)).toEqual([])
		// Same stored secret, matched by value.
		expect(await serversOf(s.sameSecret.id)).toEqual([])

		const grantFor = async (integrationId: string, actorId: string) => {
			const [g] = await db
				.select()
				.from(agentGrants)
				.where(and(eq(agentGrants.integrationId, integrationId), eq(agentGrants.actorId, actorId)))
			return g
		}
		expect((await grantFor(s.github.id, s.byReference.id))?.access).toBe('read_write')
		expect((await grantFor(s.github.id, s.bare.id))?.access).toBe('read_write')
		expect((await grantFor(s.posthog.id, s.sameSecret.id))?.access).toBe('read_write')

		// A different credential, a hand-made server and a narrower grant stay as they were.
		expect(await serversOf(s.unmatched.id)).toEqual(['github-other'])
		expect(await serversOf(s.handMade.id)).toEqual(['docs'])
		expect(await serversOf(s.narrower.id)).toEqual(['github-acme'])
		expect((await grantFor(s.github.id, s.narrower.id))?.access).toBe('read')
		expect(await grantFor(s.github.id, s.unmatched.id)).toBeUndefined()

		// Every move is in the journal, and no token value is.
		const journal = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, s.ws.id), eq(events.entityType, 'actor')))
		const moved = journal.filter(
			(e) =>
				(e.data as { change?: string } | null)?.change ===
				'tool_server_copies_moved_to_integrations',
		)
		expect(moved.map((e) => e.entityId).sort()).toEqual(
			[s.byReference.id, s.bare.id, s.sameSecret.id].sort(),
		)
		const text = JSON.stringify(journal.map((e) => e.data))
		expect(text).not.toContain(POSTHOG_SECRET)
		expect(text).not.toContain(OTHER_SECRET)

		const again = await moveCopiesOntoIntegrations(db, { apply: true })
		expect(again.agents).toBe(0)
		expect(await serversOf(s.unmatched.id)).toEqual(['github-other'])
		const after = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, s.ws.id), eq(events.entityType, 'actor')))
		expect(after).toHaveLength(journal.length)
	})
})
