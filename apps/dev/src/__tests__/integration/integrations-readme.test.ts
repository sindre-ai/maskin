import { integrations } from '@maskin/db/schema'
import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { probeMock, sourcesMock } = vi.hoisted(() => ({ probeMock: vi.fn(), sourcesMock: vi.fn() }))
vi.mock('../../lib/capabilities/probe', () => ({ probeSource: probeMock }))
vi.mock('../../lib/capabilities/sources', () => ({ enumerateSources: sourcesMock }))

import { createApiError } from '../../lib/errors'
import integrationsReadmeRoutes from '../../routes/integrations-readme'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

function appFor(actorId: string) {
	const app = new Hono<{ Variables: { db: typeof db; actorId: string } }>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		await next()
	})
	app.onError((_e, c) => c.json(createApiError('INTERNAL_ERROR', 'Internal server error'), 500))
	app.route('/api/integrations', integrationsReadmeRoutes)
	return app
}

async function setup(over: Partial<typeof integrations.$inferInsert> = {}) {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const owner = await insertActor(db, { type: 'human', name: 'Ada Owner' })
	const [row] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'slack',
			status: 'active',
			credentials: 'x',
			createdBy: owner.id,
			...over,
		})
		.returning()
	return { human, ws, owner, row }
}

function get(app: ReturnType<typeof appFor>, workspaceId: string, id: string) {
	return app.request(`/api/integrations/${id}/readme`, {
		headers: { 'x-workspace-id': workspaceId },
	})
}

describe('GET /api/integrations/:id/readme', () => {
	beforeEach(() => {
		probeMock.mockReset()
		sourcesMock.mockReset()
	})

	it('lists the owner and the tools the provider server returned', async () => {
		const { human, ws, owner, row } = await setup()
		sourcesMock.mockResolvedValue([
			{ key: 'k', entityId: row.id, probe: 'in_process', provider: 'slack', integrationId: row.id },
		])
		probeMock.mockImplementation(async (_db, _ws, _source, onListed) => {
			onListed([
				{ name: 'slack_send_message', description: 'Send a message.\nMore text' },
				{ name: 'slack_list_channels' },
			])
			return { tools: {}, specHash: null }
		})

		const res = await get(appFor(human), ws.id, row.id)
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body.owner).toEqual({ actorId: owner.id, name: 'Ada Owner' })
		expect(body.note).toBeNull()
		expect(body.tools.map((t: { name: string }) => t.name)).toEqual([
			'slack_list_channels',
			'slack_send_message',
		])
		expect(body.tools.map((t: { kind: string }) => t.kind)).toEqual(['read', 'write'])
		expect(body.markdown).toContain('2 tools, 1 read and 1 write')
		expect(body.markdown).toContain('Owner: Ada Owner')
		expect(body.markdown).toContain('- slack_send_message: Send a message.')
	})

	it('answers 404 for an integration in another workspace', async () => {
		const { human, row } = await setup()
		const other = await insertWorkspace(db, human)
		const res = await get(appFor(human), other.id, row.id)
		expect(res.status).toBe(404)
		expect(probeMock).not.toHaveBeenCalled()
	})

	it('does not ask the provider when the integration is not active', async () => {
		const { human, ws, row } = await setup({ status: 'revoked' })
		const res = await get(appFor(human), ws.id, row.id)
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body.tools).toBeNull()
		expect(body.note).toBe('Connect this tool to see what it offers.')
		expect(probeMock).not.toHaveBeenCalled()
	})

	it('says so when the provider has no tool list Maskin can read', async () => {
		const { human, ws, row } = await setup({ provider: 'gmail' })
		sourcesMock.mockResolvedValue([])
		const res = await get(appFor(human), ws.id, row.id)
		const body = await res.json()
		expect(body.tools).toBeNull()
		expect(body.note).toBe('This tool has no tool list Maskin can read.')
		expect(probeMock).not.toHaveBeenCalled()
	})

	it('explains a saved key instead of saying it has no tool list', async () => {
		const { human, ws, row } = await setup({
			provider: 'custom',
			providerMode: 'byo_apikey',
			displayName: 'danskcvrapi',
		})
		const res = await get(appFor(human), ws.id, row.id)
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body.tools).toBeNull()
		expect(body.note).toContain('KEYCHAIN_BYO_APIKEY_DANSKCVRAPI')
		expect(body.note).toContain("service's own API")
		expect(body.note).not.toContain('no tool list')
		expect(body.markdown).toContain('KEYCHAIN_BYO_APIKEY_DANSKCVRAPI')
		expect(sourcesMock).not.toHaveBeenCalled()
	})

	it('explains a saved login, and that it is never in the environment', async () => {
		const { human, ws, row } = await setup({
			provider: 'custom',
			providerMode: 'byo_login',
			displayName: 'e-conomic',
		})
		const res = await get(appFor(human), ws.id, row.id)
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body.tools).toBeNull()
		expect(body.note).toContain('never in the environment')
		expect(body.note).toContain('desktop_type')
		expect(body.note).toContain('{{keychain:e-conomic.username}}')
		expect(sourcesMock).not.toHaveBeenCalled()
	})

	it('says a saved key is not in the environment when it is inactive or switched off', async () => {
		const inactive = await setup({
			provider: 'custom',
			providerMode: 'byo_apikey',
			displayName: 'danskcvrapi',
			status: 'revoked',
		})
		const inactiveRes = await get(appFor(inactive.human), inactive.ws.id, inactive.row.id)
		const inactiveBody = await inactiveRes.json()
		expect(inactiveBody.note).toContain('not active')
		expect(inactiveBody.note).not.toContain('KEYCHAIN_BYO_APIKEY_DANSKCVRAPI')

		const off = await setup({
			provider: 'custom',
			providerMode: 'byo_apikey',
			displayName: 'danskcvrapi',
			config: { expose_to_agent_sessions: false },
		})
		const offRes = await get(appFor(off.human), off.ws.id, off.row.id)
		const offBody = await offRes.json()
		expect(offBody.note).toContain('switched off for agent sessions')
		expect(offBody.note).not.toContain('KEYCHAIN_BYO_APIKEY_DANSKCVRAPI')
	})

	it('still answers 200 with a retry note when reading the tool list fails', async () => {
		const { human, ws, row } = await setup()
		sourcesMock.mockResolvedValue([
			{
				key: 'k',
				entityId: row.id,
				probe: 'hosted_http',
				provider: 'slack',
				integrationId: row.id,
			},
		])
		probeMock.mockRejectedValue(new Error('upstream down'))
		const res = await get(appFor(human), ws.id, row.id)
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body.tools).toEqual([])
		expect(body.note).toBe('The tool list could not be read right now. Try again in a moment.')
	})
})
