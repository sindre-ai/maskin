import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { integrations, workspaceMembers } from '@maskin/db/schema'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: vi.fn(async () => {}) }))

import { encrypt } from '../../lib/crypto'
import { createApiError } from '../../lib/errors'
import { NO_MAILBOX_DRAFT_WARNING } from '../../lib/mailbox-gap'
import { insertActor, insertAgentGrant, insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { default: actorsRoutes } = await import('../../routes/actors')
const { default: graphRoutes } = await import('../../routes/graph')
const { default: objectsRoutes } = await import('../../routes/objects')

/**
 * An agent that may send from its own address but has no mailbox is told so when it saves an
 * email draft, and its page says so, instead of the approved send failing hours later. Real
 * Postgres: the answer reads the agent's mailbox, its level for Resend's own address email.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		sessionManager: unknown
		notifyBridge: unknown
	}
}

function appFor(actorId: string, actorType: 'human' | 'agent') {
	const app = new OpenAPIHono<Env>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', actorType)
		c.set('notifyBridge', {} as never)
		c.set('sessionManager', { createSession: vi.fn(async () => ({ id: 'session-1' })) })
		await next()
	})
	app.onError((_e, c) => c.json(createApiError('INTERNAL_ERROR', 'Internal server error'), 500))
	app.route('/api/graph', graphRoutes as never)
	app.route('/api/objects', objectsRoutes as never)
	app.route('/api/actors', actorsRoutes as never)
	return app
}

/** A workspace with Resend connected and an agent that may (or may not) write with it. */
async function setup(
	opts: {
		mailbox?: string | null
		access?: 'read' | 'read_write' | null
		/** The level for Resend's own address email: left out, the built-in Draft applies. */
		ownAddressEmail?: 'read' | 'draft' | 'read_write'
	} = {},
) {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const agent = await insertActor(db, {
		type: 'agent',
		name: 'Mailbox Test Agent',
		...(opts.mailbox ? { metadata: { mailbox: opts.mailbox } } : {}),
	})
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: workspace.id, actorId: agent.id, role: 'member' })
	const [resend] = await db
		.insert(integrations)
		.values({
			workspaceId: workspace.id,
			provider: 'resend',
			status: 'active',
			externalId: `resend-${crypto.randomUUID()}`,
			credentials: encrypt(JSON.stringify({ accessToken: 're_live_key' })),
			createdBy: human,
		})
		.returning()
	if (!resend) throw new Error('resend integration was not inserted')
	const access = opts.access === undefined ? 'read_write' : opts.access
	if (access) {
		await insertAgentGrant(db, {
			workspaceId: workspace.id,
			integrationId: resend.id,
			actorId: agent.id,
			access,
			...(opts.ownAddressEmail ? { groupLevels: { own_address_email: opts.ownAddressEmail } } : {}),
		})
	}
	return { human, workspace, agent }
}

type Setup = Awaited<ReturnType<typeof setup>>

const H = (s: Setup) => ({ 'X-Workspace-Id': s.workspace.id })

const EMAIL_METADATA = { kind: 'email', to: 'ada@example.com', subject: 'Thursday' }

async function createDraft(s: Setup, as: 'agent' | 'human', metadata: Record<string, unknown>) {
	const actor = as === 'agent' ? s.agent.id : s.human
	const res = await appFor(actor, as).request(
		jsonRequest(
			'POST',
			'/api/graph',
			{
				nodes: [
					{ $id: 'a', type: 'task', status: 'todo', title: 'Mail', content: 'Hi Ada', metadata },
				],
				edges: [],
			},
			H(s),
		),
	)
	expect(res.status).toBe(201)
	const body = (await res.json()) as { nodes: Array<{ id: string; warnings?: string[] }> }
	return body.nodes[0] as { id: string; warnings?: string[] }
}

describe('saving an email draft as an agent with no mailbox', () => {
	it('returns the warning on create, and the draft is saved', async () => {
		const s = await setup({ mailbox: null })
		const node = await createDraft(s, 'agent', EMAIL_METADATA)
		expect(node.warnings).toEqual([NO_MAILBOX_DRAFT_WARNING])
		// It names the tool it blocks, so it cannot be read as "this email can never go out".
		expect(NO_MAILBOX_DRAFT_WARNING).toContain('resend_send_email')
		expect(NO_MAILBOX_DRAFT_WARNING).not.toContain('cannot be sent from your address')
		expect(node.id).toBeTruthy()
	})

	it('returns the warning on update and on read', async () => {
		const s = await setup({ mailbox: null })
		const draft = await insertObject(db, s.workspace.id, s.agent.id, {
			type: 'task',
			status: 'todo',
			content: 'Hi Ada',
			metadata: EMAIL_METADATA,
		})
		const app = appFor(s.agent.id, 'agent')

		const patched = await app.request(
			jsonRequest('PATCH', `/api/objects/${draft.id}`, { content: 'Hi Ada, Thursday?' }, H(s)),
		)
		expect(patched.status).toBe(200)
		expect(((await patched.json()) as { warnings?: string[] }).warnings).toEqual([
			NO_MAILBOX_DRAFT_WARNING,
		])

		const read = await app.request(jsonRequest('GET', `/api/objects/${draft.id}`, undefined, H(s)))
		const preview = ((await read.json()) as { preview: { warnings: string[]; missing: string[] } })
			.preview
		expect(preview.warnings).toContain(NO_MAILBOX_DRAFT_WARNING)
		// A warning, never a missing field: it must not block the draft.
		expect(preview.missing).toEqual([])
	})
})

describe('no warning', () => {
	it('for an agent that has a mailbox', async () => {
		const s = await setup({ mailbox: `${crypto.randomUUID()}@example.com` })
		const node = await createDraft(s, 'agent', EMAIL_METADATA)
		expect(node.warnings).toBeUndefined()
	})

	it('for a person who saves the same draft', async () => {
		const s = await setup({ mailbox: null })
		const node = await createDraft(s, 'human', EMAIL_METADATA)
		expect(node.warnings).toBeUndefined()
	})

	it('for an object that is not an email draft', async () => {
		const s = await setup({ mailbox: null })
		const node = await createDraft(s, 'agent', {})
		expect(node.warnings).toBeUndefined()
	})

	it('for an agent that cannot send from its own address anyway', async () => {
		const readOnly = await setup({ mailbox: null, access: 'read' })
		expect((await createDraft(readOnly, 'agent', EMAIL_METADATA)).warnings).toBeUndefined()
		const readGroup = await setup({ mailbox: null, ownAddressEmail: 'read' })
		expect((await createDraft(readGroup, 'agent', EMAIL_METADATA)).warnings).toBeUndefined()
	})
})

describe('GET /api/actors/:id/access mailbox_missing', () => {
	async function mailboxMissing(s: Setup) {
		const res = await appFor(s.human, 'human').request(
			jsonRequest('GET', `/api/actors/${s.agent.id}/access`, undefined, H(s)),
		)
		expect(res.status).toBe(200)
		return ((await res.json()) as { mailbox_missing: boolean }).mailbox_missing
	}

	it('is true for an agent that may send but has no mailbox', async () => {
		expect(await mailboxMissing(await setup({ mailbox: null }))).toBe(true)
	})

	it('is false once the agent has a mailbox', async () => {
		expect(
			await mailboxMissing(await setup({ mailbox: `${crypto.randomUUID()}@example.com` })),
		).toBe(false)
	})

	it('is true at Full too, and false when own address email is set to Read', async () => {
		expect(
			await mailboxMissing(await setup({ mailbox: null, ownAddressEmail: 'read_write' })),
		).toBe(true)
		expect(await mailboxMissing(await setup({ mailbox: null, ownAddressEmail: 'read' }))).toBe(
			false,
		)
	})

	it('is false when the agent has no write access to Resend', async () => {
		expect(await mailboxMissing(await setup({ mailbox: null, access: null }))).toBe(false)
		expect(await mailboxMissing(await setup({ mailbox: null, access: 'read' }))).toBe(false)
	})
})
