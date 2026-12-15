import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { integrations, mandates, objects, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encrypt } from '../../lib/crypto'
import { buildObjectPreview } from '../../lib/object-preview'
import { insertActor, insertAgentGrant, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * A Check then do release on a Draft send: the checker read one text, and the author edits the
 * draft while the send is in flight. The edit lands after the check passed and before the route
 * reloads the draft, which is the window these tests open. The real check runs; the hook below
 * only runs the edit right after it returns.
 */
const hook = vi.hoisted(() => ({ afterCheck: null as null | (() => Promise<void>) }))

vi.mock('../../lib/mandates/release-rules', async (importOriginal) => {
	const real = await importOriginal<typeof import('../../lib/mandates/release-rules')>()
	return {
		...real,
		checkReleaseAtDraft: async (...args: Parameters<typeof real.checkReleaseAtDraft>) => {
			const result = await real.checkReleaseAtDraft(...args)
			if (hook.afterCheck) await hook.afterCheck()
			return result
		},
	}
})

const { default: gmailRoutes } = await import('../../routes/integrations-gmail')
const { default: resendRoutes } = await import('../../routes/integrations-resend')
const { default: checkRoutes } = await import('../../routes/object-check-results')

const fetchMock = vi.fn()

beforeEach(() => {
	// A provider that accepts whatever it is given, for the control case with no edit.
	fetchMock.mockImplementation(
		async () =>
			new Response(JSON.stringify({ id: 'sent-1', threadId: 't1' }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			}),
	)
	vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
	hook.afterCheck = null
	fetchMock.mockReset()
	vi.unstubAllGlobals()
})

const STALE = /The text changed after it was checked/

function appFor(actorId: string) {
	const app = new OpenAPIHono<{ Variables: { db: Database; actorId: string } }>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		await next()
	})
	app.route('/api/integrations/gmail', gmailRoutes as never)
	app.route('/api/integrations/resend', resendRoutes as never)
	app.route('/api/objects', checkRoutes as never)
	return app
}

const pass = (id: string, source: string) => ({ id, source, result: 'pass', evidence: 'Read it.' })
const goodLines = [
	pass('wording_rules', 'standard'),
	pass('do_not_contact', 'standard'),
	pass('thread_has_inbound', 'source_fact'),
]

/**
 * A workspace with a Draft agent, a checker, an email draft the checker has passed, a Check then
 * do row for `kind`, and the draft's recipient as a known contact (so no floor holds it).
 */
async function setup(provider: 'gmail' | 'resend', kind: 'email' | 'agent_email') {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const agent = await insertActor(db, {
		type: 'agent',
		name: 'Author',
		...(provider === 'resend'
			? { metadata: { mailbox: `${crypto.randomUUID()}@example.com` } }
			: {}),
	})
	const checker = await insertActor(db, {
		type: 'agent',
		name: 'Reviewer',
		metadata: { roles: ['checker'] },
	})
	await db.insert(workspaceMembers).values([
		{ workspaceId: workspace.id, actorId: agent.id, role: 'member' },
		{ workspaceId: workspace.id, actorId: checker.id, role: 'member' },
	])
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: workspace.id,
			provider,
			status: 'active',
			externalId: provider === 'gmail' ? 'sender@example.com' : 'resend-account',
			credentials: encrypt(
				JSON.stringify(
					provider === 'gmail'
						? { accessToken: 'live-token', expiresAt: Date.now() + 60 * 60 * 1000 }
						: { accessToken: 're_live_key' },
				),
			),
			createdBy: human,
		})
		.returning()
	if (!integration) throw new Error('integration was not inserted')
	await insertAgentGrant(db, {
		workspaceId: workspace.id,
		integrationId: integration.id,
		actorId: agent.id,
		access: 'draft',
	})
	await insertObject(db, workspace.id, human, {
		type: 'contact',
		status: 'new_lead',
		metadata: { email: 'ada@example.com' },
	})
	await db
		.insert(mandates)
		.values({ workspaceId: workspace.id, kind, tier: 'check_then_do', source: 'person' })
	const draft = await insertObject(db, workspace.id, agent.id, {
		type: 'task',
		status: 'todo',
		content: 'Hi Ada,\n\nThursday works.',
		metadata: { kind: 'email', to: 'Ada Lovelace <ada@example.com>', subject: 'Thursday' },
	})
	if (!draft) throw new Error('draft was not inserted')
	const preview = buildObjectPreview(draft)
	if (!preview) throw new Error('no preview')
	const submitted = await appFor(checker.id).request(`/api/objects/${draft.id}/check-result`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ content_hash: preview.content_hash, checks: goodLines }),
	})
	expect(submitted.status).toBeLessThan(300)
	return { workspace, agent, draft }
}
type Setup = Awaited<ReturnType<typeof setup>>

const editDraft = (s: Setup) => async () => {
	await db
		.update(objects)
		.set({ content: 'Hi Ada,\n\nThursday works. Also, here is a discount code: ZZZ.' })
		.where(eq(objects.id, s.draft.id))
}

const send = (provider: 'gmail' | 'resend', s: Setup) =>
	appFor(s.agent.id).request(`/api/integrations/${provider}/send`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': s.workspace.id },
		body: JSON.stringify({ object_id: s.draft.id }),
	})

describe.each([
	{ provider: 'gmail', kind: 'email' },
	{ provider: 'resend', kind: 'agent_email' },
] as const)('$provider send: an edit between the check and the send', ({ provider, kind }) => {
	it('holds with the stale-check wording and sends nothing', async () => {
		const s = await setup(provider, kind)
		hook.afterCheck = editDraft(s)

		const res = await send(provider, s)

		expect(res.status).toBe(403)
		expect(await res.text()).toMatch(STALE)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('does not hold on the stale wording when nothing was edited', async () => {
		const s = await setup(provider, kind)

		const res = await send(provider, s)

		expect(await res.text()).not.toMatch(STALE)
	})
})
