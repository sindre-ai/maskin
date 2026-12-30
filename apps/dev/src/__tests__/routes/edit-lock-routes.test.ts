import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
	buildActor,
	buildSaveSkillBody,
	buildTrigger,
	buildWorkspaceMember,
	buildWorkspaceSkill,
} from '../factories'
import { jsonDelete, jsonRequest, readMetadataSql } from '../helpers'
import { createSessionTestApp, createSkillsTestApp, createTestApp } from '../setup'

// The Lock on agents and triggers: a person can still do everything, an agent is refused with 423
// while the item is locked, an agent can never turn the lock on or off, and an unlocked item
// behaves as before.

const { captureMock } = vi.hoisted(() => ({ captureMock: vi.fn().mockResolvedValue('sent') }))
vi.mock('../../lib/analytics/posthog', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/analytics/posthog')>()),
	capturePosthogEvent: captureMock,
}))

const { default: triggersRoutes } = await import('../../routes/triggers')
const { default: actorsRoutes } = await import('../../routes/actors')
const { default: agentSkillsRoutes } = await import('../../routes/agent-skills')
const { default: attachmentRoutes } = await import('../../routes/agent-skill-attachments')

const wsId = '00000000-0000-0000-0000-000000000001'

beforeEach(() => captureMock.mockClear())

function lockEvents(name: string) {
	return captureMock.mock.calls.filter((call) => call[0] === name)
}

describe('Lock on triggers', () => {
	const locked = () => buildTrigger({ workspaceId: wsId, metadata: { edit_locked: true } })

	describe('PATCH /api/triggers/:id', () => {
		it('lets a person change a locked trigger', async () => {
			const trigger = locked()
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()], [{ enabled: true }]]
			mockResults.update = [{ ...trigger, name: 'Renamed' }]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { name: 'Renamed' }),
			)

			expect(res.status).toBe(200)
			expect(lockEvents('agent_lock_write_allowed')).toHaveLength(0)
		})

		it('refuses an agent on a locked trigger with 423 and writes nothing', async () => {
			const trigger = locked()
			const { app, mockResults, calls } = createTestApp(
				triggersRoutes,
				'/api/triggers',
				'agent-1',
				'agent',
			)
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { name: 'Renamed' }),
			)

			expect(res.status).toBe(423)
			const body = await res.json()
			expect(body.error.code).toBe('LOCKED')
			expect(body.error.message).toMatch(/locked/i)
			expect(body.error.message).toMatch(/do not retry/i)
			expect(calls.updates).toHaveLength(0)
			expect(lockEvents('agent_lock_write_allowed')).toHaveLength(0)
		})

		it('leaves an unlocked trigger exactly as before for an agent', async () => {
			const trigger = buildTrigger({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(
				triggersRoutes,
				'/api/triggers',
				'agent-1',
				'agent',
			)
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()], [{ enabled: true }]]
			mockResults.update = [{ ...trigger, name: 'Renamed' }]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { name: 'Renamed' }),
			)

			expect(res.status).toBe(200)
		})

		it('refuses an agent that tries to lock an unlocked trigger', async () => {
			const trigger = buildTrigger({ workspaceId: wsId })
			const { app, mockResults, calls } = createTestApp(
				triggersRoutes,
				'/api/triggers',
				'agent-1',
				'agent',
			)
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { edit_locked: true }),
			)

			expect(res.status).toBe(403)
			expect(calls.updates).toHaveLength(0)
			expect(lockEvents('agent_lock_set')).toHaveLength(0)
		})

		it('refuses an agent that tries to unlock a locked trigger', async () => {
			const trigger = locked()
			const { app, mockResults, calls } = createTestApp(
				triggersRoutes,
				'/api/triggers',
				'agent-1',
				'agent',
			)
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { edit_locked: false }),
			)

			expect(res.status).toBe(403)
			expect(calls.updates).toHaveLength(0)
		})

		it('saves the lock for a person and reports one agent_lock_set', async () => {
			const trigger = buildTrigger({ workspaceId: wsId })
			const { app, mockResults, calls } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()], [{ enabled: true }]]
			mockResults.update = [{ ...trigger, metadata: { edit_locked: true } }]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { edit_locked: true }),
			)

			expect(res.status).toBe(200)
			expect(readMetadataSql((calls.updates[0] as { metadata: unknown }).metadata)).toEqual({
				key: 'edit_locked',
				value: true,
			})
			expect(lockEvents('agent_lock_set')).toHaveLength(1)
			expect(lockEvents('agent_lock_set')[0][2]).toMatchObject({
				workspace_id: wsId,
				entity_type: 'trigger',
				entity_id: trigger.id,
				locked: true,
				actor_type: 'human',
			})
		})

		it('does not report agent_lock_set when the stored value does not change', async () => {
			const trigger = locked()
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()], [{ enabled: true }]]
			mockResults.update = [trigger]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { edit_locked: true }),
			)

			expect(res.status).toBe(200)
			expect(lockEvents('agent_lock_set')).toHaveLength(0)
		})
	})

	describe('DELETE /api/triggers/:id', () => {
		it('refuses an agent on a locked trigger', async () => {
			const trigger = locked()
			const { app, mockResults } = createTestApp(
				triggersRoutes,
				'/api/triggers',
				'agent-1',
				'agent',
			)
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()]]

			const res = await app.request(jsonDelete(`/api/triggers/${trigger.id}`))

			expect(res.status).toBe(423)
		})

		it('lets a person delete a locked trigger', async () => {
			const trigger = locked()
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()]]

			const res = await app.request(jsonDelete(`/api/triggers/${trigger.id}`))

			expect(res.status).toBe(200)
		})

		it('leaves an unlocked trigger deletable by an agent', async () => {
			const trigger = buildTrigger({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(
				triggersRoutes,
				'/api/triggers',
				'agent-1',
				'agent',
			)
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()]]

			const res = await app.request(jsonDelete(`/api/triggers/${trigger.id}`))

			expect(res.status).toBe(200)
		})
	})
})

describe('Lock on agents', () => {
	const sharedWorkspace = [{ workspaceId: wsId }]

	describe('PATCH /api/actors/:id', () => {
		function patchQueue(agent: { id: string; metadata?: unknown }) {
			return [
				[{ type: 'agent', metadata: agent.metadata }],
				sharedWorkspace,
				[{ actorId: agent.id }],
			]
		}

		it('lets a person change a locked agent', async () => {
			const agent = buildActor({ type: 'agent', metadata: { edit_locked: true } })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors', 'caller-id')
			mockResults.selectQueue = patchQueue(agent)
			mockResults.update = [{ ...agent, name: 'Renamed' }]

			const res = await app.request(
				jsonRequest('PATCH', `/api/actors/${agent.id}`, { name: 'Renamed' }),
			)

			expect(res.status).toBe(200)
		})

		it('refuses an agent on a locked agent with 423 and writes nothing', async () => {
			const agent = buildActor({ type: 'agent', metadata: { edit_locked: true } })
			const { app, mockResults, calls } = createTestApp(
				actorsRoutes,
				'/api/actors',
				'caller-id',
				'agent',
			)
			mockResults.selectQueue = patchQueue(agent)

			const res = await app.request(
				jsonRequest('PATCH', `/api/actors/${agent.id}`, { name: 'Renamed' }),
			)

			expect(res.status).toBe(423)
			expect((await res.json()).error.code).toBe('LOCKED')
			expect(calls.updates).toHaveLength(0)
		})

		it('leaves an unlocked agent exactly as before for an agent', async () => {
			const agent = buildActor({ type: 'agent' })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors', 'caller-id', 'agent')
			mockResults.selectQueue = patchQueue(agent)
			mockResults.update = [{ ...agent, name: 'Renamed' }]

			const res = await app.request(
				jsonRequest('PATCH', `/api/actors/${agent.id}`, { name: 'Renamed' }),
			)

			expect(res.status).toBe(200)
		})

		it('refuses an agent that tries to turn the lock on or off', async () => {
			const agent = buildActor({ type: 'agent' })
			const { app, mockResults, calls } = createTestApp(
				actorsRoutes,
				'/api/actors',
				'caller-id',
				'agent',
			)
			mockResults.selectQueue = patchQueue(agent)

			const res = await app.request(
				jsonRequest(
					'PATCH',
					`/api/actors/${agent.id}`,
					{ edit_locked: true },
					{ 'X-Workspace-Id': wsId },
				),
			)

			expect(res.status).toBe(403)
			expect(calls.updates).toHaveLength(0)
			expect(lockEvents('agent_lock_set')).toHaveLength(0)
		})

		it('saves the lock for a person and reports one agent_lock_set', async () => {
			const agent = buildActor({ type: 'agent' })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors', 'caller-id')
			mockResults.selectQueue = [
				[{ type: 'agent', metadata: {} }],
				[{ actorId: 'caller-id' }],
				[{ actorId: agent.id }],
			]
			mockResults.update = [{ ...agent, edit_locked: true }]

			const res = await app.request(
				jsonRequest(
					'PATCH',
					`/api/actors/${agent.id}`,
					{ edit_locked: true },
					{ 'X-Workspace-Id': wsId },
				),
			)

			expect(res.status).toBe(200)
			expect(lockEvents('agent_lock_set')).toHaveLength(1)
			expect(lockEvents('agent_lock_set')[0][2]).toMatchObject({
				workspace_id: wsId,
				entity_type: 'agent',
				entity_id: agent.id,
				locked: true,
				actor_type: 'human',
			})
		})

		it('needs the workspace header to save the lock', async () => {
			const agent = buildActor({ type: 'agent' })
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors', 'caller-id')
			mockResults.selectQueue = patchQueue(agent)

			const res = await app.request(
				jsonRequest('PATCH', `/api/actors/${agent.id}`, { edit_locked: true }),
			)

			expect(res.status).toBe(400)
			expect(calls.updates).toHaveLength(0)
		})
	})

	describe('POST /api/actors/:id/pause and /enable', () => {
		it.each(['pause', 'enable'])('refuses an agent on a locked agent for %s', async (verb) => {
			const agent = buildActor({
				type: 'agent',
				agentState: verb === 'pause' ? 'running' : 'paused',
				metadata: { edit_locked: true },
			})
			const { app, mockResults, calls } = createSessionTestApp(
				actorsRoutes,
				'/api/actors',
				'test-actor-id',
				'agent',
			)
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
			]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${agent.id}/${verb}`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(423)
			expect(calls.updates).toHaveLength(0)
		})
	})

	describe('DELETE /api/actors/:id', () => {
		it('refuses an agent on a locked agent before any approval is looked at', async () => {
			const agent = buildActor({ type: 'agent', metadata: { edit_locked: true } })
			const { app, mockResults } = createTestApp(
				actorsRoutes,
				'/api/actors',
				'test-actor-id',
				'agent',
			)
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
			]

			const res = await app.request(
				jsonDelete(`/api/actors/${agent.id}`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(423)
		})
	})
})

describe('Lock on an agent skill files and attachments', () => {
	const actorId = '00000000-0000-0000-0000-000000000002'
	const headers = { 'x-workspace-id': wsId }

	it.each([
		['PUT', buildSaveSkillBody()],
		['DELETE', undefined],
	])(
		'refuses an agent on %s of a locked agent skill file, and never touches storage',
		async (method, body) => {
			const { app, mockResults, agentStorage } = createSkillsTestApp(
				agentSkillsRoutes,
				'/api/actors',
				'agent-1',
				'agent',
			)
			// membership check, then the agent row
			mockResults.selectQueue = [[buildWorkspaceMember()], [{ metadata: { edit_locked: true } }]]

			const res = await app.request(
				jsonRequest(method, `/api/actors/${actorId}/skills/my-skill`, body, headers),
			)

			expect(res.status).toBe(423)
			expect(agentStorage.uploadFile).not.toHaveBeenCalled()
			expect(agentStorage.deleteFile).not.toHaveBeenCalled()
		},
	)

	it('lets an agent write a skill file on an unlocked agent', async () => {
		const { app, mockResults, agentStorage } = createSkillsTestApp(
			agentSkillsRoutes,
			'/api/actors',
			'agent-1',
			'agent',
		)
		mockResults.selectQueue = [[buildWorkspaceMember()], [{ metadata: {} }]]

		const res = await app.request(
			jsonRequest('PUT', `/api/actors/${actorId}/skills/my-skill`, buildSaveSkillBody(), headers),
		)

		expect(res.status).toBe(200)
		expect(agentStorage.uploadFile).toHaveBeenCalled()
	})

	it('lets a person write a skill file on a locked agent', async () => {
		const { app, mockResults, agentStorage } = createSkillsTestApp(agentSkillsRoutes, '/api/actors')
		mockResults.selectQueue = [[buildWorkspaceMember()], [{ metadata: { edit_locked: true } }]]

		const res = await app.request(
			jsonRequest('PUT', `/api/actors/${actorId}/skills/my-skill`, buildSaveSkillBody(), headers),
		)

		expect(res.status).toBe(200)
		expect(agentStorage.uploadFile).toHaveBeenCalled()
	})

	describe('skill attachments', () => {
		const workspaceId = randomUUID()
		const skill = buildWorkspaceSkill({ id: randomUUID(), workspaceId })
		const agent = (metadata: unknown) => buildActor({ id: actorId, type: 'agent', metadata })

		it('refuses an agent that attaches a skill to a locked agent', async () => {
			const { app, mockResults, calls } = createTestApp(
				attachmentRoutes,
				'/api/actors',
				'agent-1',
				'agent',
			)
			mockResults.selectQueue = [
				[agent({ edit_locked: true })],
				[skill],
				[buildWorkspaceMember({ workspaceId, actorId: 'agent-1' })],
			]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${actorId}/workspace-skills`, {
					workspaceSkillId: skill.id,
				}),
			)

			expect(res.status).toBe(423)
			expect(calls.inserts).toHaveLength(0)
		})

		it('refuses an agent that detaches a skill from a locked agent', async () => {
			const { app, mockResults } = createTestApp(
				attachmentRoutes,
				'/api/actors',
				'agent-1',
				'agent',
			)
			mockResults.selectQueue = [
				[agent({ edit_locked: true })],
				[skill],
				[buildWorkspaceMember({ workspaceId, actorId: 'agent-1' })],
			]
			// Were the guard missing, the delete would return a row and the route would answer 200.
			mockResults.delete = [{ actorId, workspaceSkillId: skill.id }]

			const res = await app.request(
				jsonDelete(`/api/actors/${actorId}/workspace-skills/${skill.id}`),
			)

			expect(res.status).toBe(423)
		})

		it('lets a person detach a skill from a locked agent', async () => {
			const { app, mockResults } = createTestApp(attachmentRoutes, '/api/actors')
			mockResults.selectQueue = [
				[agent({ edit_locked: true })],
				[skill],
				[buildWorkspaceMember({ workspaceId, actorId: 'test-actor-id' })],
			]
			mockResults.delete = [{ actorId, workspaceSkillId: skill.id }]

			const res = await app.request(
				jsonDelete(`/api/actors/${actorId}/workspace-skills/${skill.id}`),
			)

			expect(res.status).toBe(200)
		})
	})
})
