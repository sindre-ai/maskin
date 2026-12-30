import { actors, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { vi } from 'vitest'

// global-setup already loads lib/sentry (through llm-routing) with the real client before this file
// registers its mock, so the app modules below are re-imported after resetModules to pick it up.
const { captureMessage } = vi.hoisted(() => ({ captureMessage: vi.fn() }))

vi.mock('@sentry/node', () => ({
	init: vi.fn(),
	captureException: vi.fn(),
	captureMessage,
	addBreadcrumb: vi.fn(),
	setUser: vi.fn(),
	setTag: vi.fn(),
}))

import { insertActor, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

vi.resetModules()
const { default: actorsRoutes } = await import('../../routes/actors')

const ws = (workspaceId: string) => ({ 'X-Workspace-Id': workspaceId })

async function addAgent(workspaceId: string, systemPrompt: string | null) {
	const agent = await insertActor(db, { type: 'agent', name: 'Prompted' })
	await db.update(actors).set({ systemPrompt }).where(eq(actors.id, agent.id))
	await db.insert(workspaceMembers).values({ workspaceId, actorId: agent.id, role: 'member' })
	return agent
}

async function savedPrompt(id: string) {
	const [row] = await db
		.select({ systemPrompt: actors.systemPrompt })
		.from(actors)
		.where(eq(actors.id, id))
	return row?.systemPrompt
}

describe('PATCH /api/actors/:id system prompt guard', () => {
	beforeEach(() => captureMessage.mockClear())

	it('refuses an empty prompt with 422 SYSTEM_PROMPT_WOULD_EMPTY and keeps the saved one', async () => {
		const app = createIntegrationApp({ path: '/api/actors', module: actorsRoutes })
		const workspace = await insertWorkspace(db, getTestActorId())
		const agent = await addAgent(workspace.id, 'Be thorough.')

		const res = await app.request(
			jsonRequest('PATCH', `/api/actors/${agent.id}`, { system_prompt: '' }, ws(workspace.id)),
		)
		expect(res.status).toBe(422)
		const body = (await res.json()) as { error: { code: string } }
		expect(body.error.code).toBe('SYSTEM_PROMPT_WOULD_EMPTY')
		expect(await savedPrompt(agent.id)).toBe('Be thorough.')
		expect(captureMessage).toHaveBeenCalledTimes(1)
		expect(captureMessage.mock.calls[0]?.[1]).toMatchObject({
			extra: expect.objectContaining({ cause: 'empty_write', writePath: 'patch_actor' }),
		})
	})

	it('refuses a whitespace-only prompt', async () => {
		const app = createIntegrationApp({ path: '/api/actors', module: actorsRoutes })
		const workspace = await insertWorkspace(db, getTestActorId())
		const agent = await addAgent(workspace.id, 'Be thorough.')

		const res = await app.request(
			jsonRequest('PATCH', `/api/actors/${agent.id}`, { system_prompt: '  \n ' }, ws(workspace.id)),
		)
		expect(res.status).toBe(422)
		expect(await savedPrompt(agent.id)).toBe('Be thorough.')
	})

	it('accepts a shorter non-empty prompt', async () => {
		const app = createIntegrationApp({ path: '/api/actors', module: actorsRoutes })
		const workspace = await insertWorkspace(db, getTestActorId())
		const agent = await addAgent(workspace.id, 'Be thorough and detailed.')

		const res = await app.request(
			jsonRequest(
				'PATCH',
				`/api/actors/${agent.id}`,
				{ system_prompt: 'Brief.' },
				ws(workspace.id),
			),
		)
		expect(res.status).toBe(200)
		expect(await savedPrompt(agent.id)).toBe('Brief.')
		expect(captureMessage).not.toHaveBeenCalled()
	})

	it('leaves the prompt alone when the body does not send one', async () => {
		const app = createIntegrationApp({ path: '/api/actors', module: actorsRoutes })
		const workspace = await insertWorkspace(db, getTestActorId())
		const agent = await addAgent(workspace.id, 'Be thorough.')

		const res = await app.request(
			jsonRequest(
				'PATCH',
				`/api/actors/${agent.id}`,
				{ description: 'New tagline' },
				ws(workspace.id),
			),
		)
		expect(res.status).toBe(200)
		expect(await savedPrompt(agent.id)).toBe('Be thorough.')
		expect(captureMessage).not.toHaveBeenCalled()
	})

	it('allows an empty prompt on an agent that has none yet', async () => {
		const app = createIntegrationApp({ path: '/api/actors', module: actorsRoutes })
		const workspace = await insertWorkspace(db, getTestActorId())
		const agent = await addAgent(workspace.id, null)

		const res = await app.request(
			jsonRequest('PATCH', `/api/actors/${agent.id}`, { system_prompt: '' }, ws(workspace.id)),
		)
		expect(res.status).toBe(200)
		expect(captureMessage).not.toHaveBeenCalled()
	})
})
