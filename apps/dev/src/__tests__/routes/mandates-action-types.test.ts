import { describe, expect, it } from 'vitest'
import { jsonRequest } from '../helpers'
import { createTestApp } from '../setup'

const { default: mandatesRoutes } = await import('../../routes/mandates')

const WORKSPACE = '5b0c7a3e-2d4f-4e6a-9c1b-7e8f9a0b1c2d'

const body = (actionTypes: unknown) => ({
	kind: 'email',
	tier: 'ask',
	action_types: actionTypes,
})

describe('POST /api/mandates/rows action types', () => {
	it('refuses an empty list, so "covers nothing" never silently blocks everything', async () => {
		const { app } = createTestApp(mandatesRoutes, '/api/mandates')
		const res = await app.request(
			jsonRequest('POST', '/api/mandates/rows', body([]), { 'X-Workspace-Id': WORKSPACE }),
		)
		expect(res.status).toBe(400)
	})

	it('refuses a type that is not one of the six', async () => {
		const { app } = createTestApp(mandatesRoutes, '/api/mandates')
		const res = await app.request(
			jsonRequest('POST', '/api/mandates/rows', body(['publish']), {
				'X-Workspace-Id': WORKSPACE,
			}),
		)
		expect(res.status).toBe(400)
	})

	it('refuses an empty list on the replay preview too', async () => {
		const { app } = createTestApp(mandatesRoutes, '/api/mandates')
		const res = await app.request(
			jsonRequest('POST', '/api/mandates/replay-preview', body([]), {
				'X-Workspace-Id': WORKSPACE,
			}),
		)
		expect(res.status).toBe(400)
	})
})
