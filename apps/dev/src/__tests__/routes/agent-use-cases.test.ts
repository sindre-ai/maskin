import { randomUUID } from 'node:crypto'
import { EXAMPLE_USE_CASE } from '@mandat/api'
import agentUseCasesRoutes from '../../routes/agent-use-cases'
import { jsonRequest } from '../helpers'
import { createTestApp } from '../setup'

/**
 * A use case widens what an agent may do, so install and remove are for a human admin or owner,
 * the same bar as the mandate rows. A plain member and an agent are both refused, and nothing is
 * written.
 */
describe('install and remove a use case: who may', () => {
	const workspaceId = randomUUID()
	const agentId = randomUUID()
	const headers = { 'X-Workspace-Id': workspaceId }
	const install = () =>
		jsonRequest('POST', `/api/actors/${agentId}/use-cases`, { useCase: EXAMPLE_USE_CASE }, headers)
	const remove = () =>
		jsonRequest(
			'DELETE',
			`/api/actors/${agentId}/use-cases/${EXAMPLE_USE_CASE.key}`,
			undefined,
			headers,
		)

	const callers = [
		{ name: 'a human member', row: { role: 'member', type: 'human' } },
		{ name: 'a human viewer', row: { role: 'viewer', type: 'human' } },
		{ name: 'an agent that is an admin', row: { role: 'admin', type: 'agent' } },
	]

	for (const { name, row } of callers) {
		it(`refuses install from ${name} with 403 and writes nothing`, async () => {
			const { app, mockResults, calls } = createTestApp(agentUseCasesRoutes, '/api/actors')
			mockResults.select = [row]
			const res = await app.request(install())
			expect(res.status).toBe(403)
			expect(calls.inserts).toHaveLength(0)
			expect(calls.updates).toHaveLength(0)
		})

		it(`refuses remove from ${name} with 403 and writes nothing`, async () => {
			const { app, mockResults, calls } = createTestApp(agentUseCasesRoutes, '/api/actors')
			mockResults.select = [row]
			const res = await app.request(remove())
			expect(res.status).toBe(403)
			expect(calls.inserts).toHaveLength(0)
			expect(calls.updates).toHaveLength(0)
		})
	}

	it('lets a human admin past the gate (the target here is not an agent, so 404)', async () => {
		const { app, mockResults } = createTestApp(agentUseCasesRoutes, '/api/actors')
		mockResults.select = [{ role: 'admin', type: 'human' }]
		const res = await app.request(install())
		expect(res.status).toBe(404)
	})
})
