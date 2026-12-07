import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCreateTriggerBody, buildTrigger, buildWorkspaceMember } from '../factories'
import { jsonDelete, jsonGet, jsonRequest, readMetadataSql } from '../helpers'
import { createTestApp } from '../setup'

const { runSlackTriggerSetupMock } = vi.hoisted(() => ({
	runSlackTriggerSetupMock: vi.fn().mockResolvedValue(undefined),
}))

const { modelCheckMock } = vi.hoisted(() => ({
	modelCheckMock: vi.fn().mockResolvedValue(null),
}))

// The workspace lookup behind the check is covered with the agent model check; here only what the
// route does with its answer.
vi.mock('../../lib/agent-model-check', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../lib/agent-model-check')>()
	return { ...actual, checkAgentModelForWorkspace: modelCheckMock }
})

vi.mock('../../services/slack-trigger-setup', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../services/slack-trigger-setup')>()
	return {
		...actual,
		runSlackTriggerSetup: runSlackTriggerSetupMock,
	}
})

const { default: triggersRoutes } = await import('../../routes/triggers')

const wsId = '00000000-0000-0000-0000-000000000001'
const testerActorId = 'test-actor-id'
const targetActorId = '00000000-0000-0000-0000-0000000000a1'

beforeEach(() => {
	runSlackTriggerSetupMock.mockClear()
	modelCheckMock.mockReset()
	modelCheckMock.mockResolvedValue(null)
})

describe('Triggers Routes', () => {
	describe('POST /api/triggers', () => {
		it('creates a trigger and returns 201', async () => {
			const trigger = buildTrigger({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.insert = [trigger]
			// The target agent is a member of the workspace.
			mockResults.select = [{ id: targetActorId }]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/triggers',
					buildCreateTriggerBody({ target_actor_id: targetActorId }),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.id).toBe(trigger.id)
			expect(body.name).toBe(trigger.name)
			expect(body.enabled).toBe(true)
		})

		it('keeps config.model on the saved trigger and checks it against the workspace', async () => {
			const trigger = buildTrigger({
				workspaceId: wsId,
				type: 'cron',
				config: { expression: '30 10 * * *', model: 'claude-haiku-4-5-20251001' },
			})
			const { app, mockResults, calls } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.insert = [trigger]
			mockResults.select = [{ id: targetActorId }]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/triggers',
					buildCreateTriggerBody({
						type: 'cron',
						target_actor_id: targetActorId,
						config: { expression: '30 10 * * *', model: ' claude-haiku-4-5-20251001 ' },
					}),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			// The schema must not strip the field: it is what is written to the row.
			expect(JSON.stringify(calls.inserts)).toContain('claude-haiku-4-5-20251001')
			expect(modelCheckMock).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					workspaceId: wsId,
					model: 'claude-haiku-4-5-20251001',
					storedModel: undefined,
				}),
			)
		})

		it('refuses a model the workspace cannot run, in the words of the check, and writes nothing', async () => {
			const refusal =
				'"gpt-9" is not a model Maskin offers. Models this workspace can run: claude-opus-5-5.'
			modelCheckMock.mockResolvedValue(refusal)
			const { app, calls } = createTestApp(triggersRoutes, '/api/triggers')

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/triggers',
					buildCreateTriggerBody({
						type: 'cron',
						config: { expression: '30 10 * * *', model: 'gpt-9' },
					}),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toBe(refusal)
			expect(body.error.details).toEqual([{ field: 'config.model', message: refusal }])
			expect(calls.inserts).toHaveLength(0)
		})

		it('does not check anything when the trigger names no model (Agent default)', async () => {
			const trigger = buildTrigger({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.insert = [trigger]
			mockResults.select = [{ id: targetActorId }]

			await app.request(
				jsonRequest(
					'POST',
					'/api/triggers',
					buildCreateTriggerBody({ target_actor_id: targetActorId }),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(modelCheckMock).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ model: undefined }),
			)
		})

		it('returns 400 for invalid cron expression', async () => {
			const { app } = createTestApp(triggersRoutes, '/api/triggers')

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/triggers',
					buildCreateTriggerBody({ type: 'cron', config: { expression: 'not-valid' } }),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.code).toBe('VALIDATION_ERROR')
		})

		it.each(['llm_route', 'llm_oauth_slot'])(
			'returns 400 naming %s when it is sent in config, and writes nothing',
			async (field) => {
				const { app, calls } = createTestApp(triggersRoutes, '/api/triggers')

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/triggers',
						buildCreateTriggerBody({
							type: 'cron',
							config: { expression: '30 10 * * *', [field]: 'claude_oauth' },
						}),
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(400)
				const body = await res.json()
				expect(body.error.code).toBe('VALIDATION_ERROR')
				expect(body.error.message).toContain(`config.${field}`)
				expect(calls.inserts).toHaveLength(0)
			},
		)

		it('fires runSlackTriggerSetup post-commit for a Slack event trigger with channel_ids', async () => {
			const config = {
				entity_type: 'slack.channel_message',
				action: 'created',
				conditions: [{ field: 'event.channel', operator: 'in', value: ['C1', 'C2'] }],
			}
			const trigger = buildTrigger({
				workspaceId: wsId,
				type: 'event',
				name: 'Sales alerts',
				config,
			})
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.insert = [trigger]
			// The target agent is a member of the workspace.
			mockResults.select = [{ id: targetActorId }]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/triggers',
					buildCreateTriggerBody({
						type: 'event',
						name: 'Sales alerts',
						config,
						target_actor_id: targetActorId,
					}),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			expect(runSlackTriggerSetupMock).toHaveBeenCalledTimes(1)
			expect(runSlackTriggerSetupMock).toHaveBeenCalledWith(expect.anything(), {
				triggerId: trigger.id,
				workspaceId: wsId,
				channelIds: ['C1', 'C2'],
				triggerName: 'Sales alerts',
				actorId: testerActorId,
			})
		})

		it('does not fire the setup service for a non-Slack trigger', async () => {
			const trigger = buildTrigger({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.insert = [trigger]
			// The target agent is a member of the workspace.
			mockResults.select = [{ id: targetActorId }]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/triggers',
					buildCreateTriggerBody({ target_actor_id: targetActorId }),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			expect(runSlackTriggerSetupMock).not.toHaveBeenCalled()
		})

		describe("starting the item's driver", () => {
			const itemDriverBody = (overrides?: Record<string, unknown>) => {
				const { target_actor_id: _omitted, ...body } = buildCreateTriggerBody({
					config: { entity_type: 'task', action: 'status_changed', target: 'item_driver' },
					...overrides,
				})
				return body
			}

			it('saves without a target agent and keeps the caller as the placeholder', async () => {
				const trigger = buildTrigger({ workspaceId: wsId })
				const { app, mockResults, calls } = createTestApp(triggersRoutes, '/api/triggers')
				mockResults.insert = [trigger]
				mockResults.select = [{ id: testerActorId }]

				const res = await app.request(
					jsonRequest('POST', '/api/triggers', itemDriverBody(), { 'x-workspace-id': wsId }),
				)

				expect(res.status).toBe(201)
				expect(calls.inserts[0]).toMatchObject({
					targetActorId: testerActorId,
					config: { target: 'item_driver' },
				})
			})

			it.each([
				[
					'a schedule',
					{
						type: 'cron',
						config: { expression: '*/5 * * * *', target: 'item_driver' },
						target_actor_id: targetActorId,
					},
				],
				[
					'an event that is not on an item',
					{
						config: {
							entity_type: 'slack.channel_message',
							action: 'received',
							target: 'item_driver',
						},
					},
				],
			])('returns 400 for %s, and writes nothing', async (_name, overrides) => {
				const { app, calls } = createTestApp(triggersRoutes, '/api/triggers')

				const res = await app.request(
					jsonRequest('POST', '/api/triggers', itemDriverBody(overrides), {
						'x-workspace-id': wsId,
					}),
				)

				expect(res.status).toBe(400)
				expect(calls.inserts).toHaveLength(0)
			})

			it('returns 400 when an event trigger has neither an agent nor the item driver', async () => {
				const { app, calls } = createTestApp(triggersRoutes, '/api/triggers')
				const { target_actor_id: _omitted, ...body } = buildCreateTriggerBody()

				const res = await app.request(
					jsonRequest('POST', '/api/triggers', body, { 'x-workspace-id': wsId }),
				)

				expect(res.status).toBe(400)
				expect(calls.inserts).toHaveLength(0)
			})
		})

		it('returns 404 and writes nothing when the target agent is not a member of the workspace', async () => {
			const { app, mockResults, calls } = createTestApp(triggersRoutes, '/api/triggers')
			// The membership lookup finds no row for the target agent in this workspace.
			mockResults.select = []

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/triggers',
					buildCreateTriggerBody({ target_actor_id: targetActorId }),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(404)
			expect(calls.inserts).toHaveLength(0)
		})
	})

	describe('GET /api/triggers', () => {
		it('returns 200 with list of triggers and X-Total-Count matching row count when unpaginated', async () => {
			const t1 = buildTrigger({ workspaceId: wsId })
			const t2 = buildTrigger({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.select = [t1, t2]

			const res = await app.request(jsonGet('/api/triggers', { 'x-workspace-id': wsId }))

			expect(res.status).toBe(200)
			expect(res.headers.get('x-total-count')).toBe('2')
			const body = await res.json()
			expect(body).toHaveLength(2)
		})

		it('surfaces total trigger count beyond the page cap when limit is set', async () => {
			const page = [buildTrigger({ workspaceId: wsId })]
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [page, [{ value: 250 }]]

			const res = await app.request(
				jsonGet('/api/triggers?limit=1&offset=0', { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			expect(res.headers.get('x-total-count')).toBe('250')
			const body = await res.json()
			expect(body).toHaveLength(1)
		})

		it('rejects oversized limit query at the boundary', async () => {
			const { app } = createTestApp(triggersRoutes, '/api/triggers')

			const res = await app.request(jsonGet('/api/triggers?limit=999', { 'x-workspace-id': wsId }))

			expect(res.status).toBe(400)
		})
	})

	describe('PATCH /api/triggers/:id', () => {
		it('returns 200 when trigger updated', async () => {
			const trigger = buildTrigger()
			const updated = { ...trigger, name: 'Updated Trigger' }
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			// Trigger row, the caller's membership, then the stored row read under the lock.
			mockResults.selectQueue = [
				[trigger],
				[buildWorkspaceMember()],
				[{ enabled: trigger.enabled }],
			]
			mockResults.update = [updated]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { name: 'Updated Trigger' }),
			)

			expect(res.status).toBe(200)
		})

		it('returns 404 and updates nothing when the new target agent is not a workspace member', async () => {
			const trigger = buildTrigger()
			const { app, mockResults, calls } = createTestApp(triggersRoutes, '/api/triggers')
			// Trigger row, the caller's membership, then no membership row for the target.
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()], []]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { target_actor_id: targetActorId }),
			)

			expect(res.status).toBe(404)
			expect(calls.updates).toHaveLength(0)
		})

		it("moves a trigger onto the item's driver and back", async () => {
			const trigger = buildTrigger({
				type: 'event',
				config: { entity_type: 'task', action: 'created' },
			})
			const { app, mockResults, calls } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [
				[trigger],
				[buildWorkspaceMember()],
				[{ enabled: trigger.enabled }],
			]
			mockResults.update = [trigger]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, {
					config: { entity_type: 'task', action: 'created', target: 'item_driver' },
				}),
			)

			expect(res.status).toBe(200)
			expect(calls.updates[0]).toMatchObject({ targetActorId: testerActorId })

			// Back to a fixed agent: the agent has to be named, since the column only held a placeholder.
			const onDriver = buildTrigger({
				type: 'event',
				config: { entity_type: 'task', action: 'created', target: 'item_driver' },
			})
			const back = createTestApp(triggersRoutes, '/api/triggers')
			back.mockResults.selectQueue = [[onDriver], [buildWorkspaceMember()]]
			const backRes = await back.app.request(
				jsonRequest('PATCH', `/api/triggers/${onDriver.id}`, {
					config: { entity_type: 'task', action: 'created' },
				}),
			)

			expect(backRes.status).toBe(400)
			expect(back.calls.updates).toHaveLength(0)
		})

		it('returns 404 when trigger not found', async () => {
			const { app } = createTestApp(triggersRoutes, '/api/triggers')

			const res = await app.request(
				jsonRequest('PATCH', '/api/triggers/00000000-0000-0000-0000-000000000099', {
					name: 'Nope',
				}),
			)

			expect(res.status).toBe(404)
		})

		it.each(['llm_route', 'llm_oauth_slot'])(
			'returns 400 naming %s when it is sent in config, and updates nothing',
			async (field) => {
				const trigger = buildTrigger({ type: 'cron', config: { expression: '*/5 * * * *' } })
				const { app, mockResults, calls } = createTestApp(triggersRoutes, '/api/triggers')
				mockResults.selectQueue = [[trigger], [buildWorkspaceMember()]]

				const res = await app.request(
					jsonRequest('PATCH', `/api/triggers/${trigger.id}`, {
						config: { expression: '30 10 * * *', [field]: 'claude_oauth' },
					}),
				)

				expect(res.status).toBe(400)
				const body = await res.json()
				expect(body.error.code).toBe('VALIDATION_ERROR')
				expect(body.error.message).toContain(`config.${field}`)
				expect(calls.updates).toHaveLength(0)
			},
		)

		it('refuses a changed model the workspace cannot run, and updates nothing', async () => {
			const refusal = '"gpt-9" is not a model Maskin offers.'
			modelCheckMock.mockResolvedValue(refusal)
			const trigger = buildTrigger({ type: 'cron', config: { expression: '*/5 * * * *' } })
			const { app, mockResults, calls } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, {
					config: { expression: '*/5 * * * *', model: 'gpt-9' },
				}),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.details).toEqual([{ field: 'config.model', message: refusal }])
			expect(calls.updates).toHaveLength(0)
		})

		it('judges the model against the one already stored, so an unrelated edit is not re-checked', async () => {
			const trigger = buildTrigger({
				type: 'cron',
				config: { expression: '*/5 * * * *', model: 'claude-haiku-4-5-20251001' },
			})
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			// Trigger row, the caller's membership, then the stored row read under the lock.
			mockResults.selectQueue = [
				[trigger],
				[buildWorkspaceMember()],
				[{ enabled: trigger.enabled }],
			]
			mockResults.update = [trigger]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, {
					config: { expression: '0 9 * * *', model: 'claude-haiku-4-5-20251001' },
				}),
			)

			expect(res.status).toBe(200)
			expect(modelCheckMock).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					model: 'claude-haiku-4-5-20251001',
					storedModel: 'claude-haiku-4-5-20251001',
				}),
			)
		})

		it('returns 400 for invalid cron expression on cron trigger', async () => {
			const trigger = buildTrigger({ type: 'cron', config: { expression: '*/5 * * * *' } })
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, {
					config: { expression: 'bad' },
				}),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.code).toBe('VALIDATION_ERROR')
		})

		it('fires runSlackTriggerSetup post-commit when a Slack trigger is updated', async () => {
			const config = {
				entity_type: 'slack.channel_message',
				action: 'created',
				conditions: [{ field: 'event.channel', operator: 'in', value: ['CNEW'] }],
			}
			const trigger = buildTrigger({ workspaceId: wsId, type: 'event', name: 'Alerts', config })
			const updated = { ...trigger, config }
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [
				[trigger],
				[buildWorkspaceMember()],
				[{ enabled: trigger.enabled }],
			]
			mockResults.update = [updated]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, {
					type: 'event',
					config,
				}),
			)

			expect(res.status).toBe(200)
			expect(runSlackTriggerSetupMock).toHaveBeenCalledTimes(1)
			expect(runSlackTriggerSetupMock).toHaveBeenCalledWith(expect.anything(), {
				triggerId: trigger.id,
				workspaceId: trigger.workspaceId,
				channelIds: ['CNEW'],
				triggerName: 'Alerts',
				actorId: testerActorId,
			})
		})

		// Removing the last channel must still reach the service: it owns the
		// branch that clears stale `slack_setup` outcomes. Before this, the route
		// short-circuited on an empty channel list and that branch was
		// unreachable, so the form kept showing failures for channels the
		// trigger no longer listened on.
		it('fires runSlackTriggerSetup with an empty list when the last channel is removed', async () => {
			const config = {
				entity_type: 'slack.channel_message',
				action: 'created',
				conditions: [],
			}
			const trigger = buildTrigger({ workspaceId: wsId, type: 'event', name: 'Alerts' })
			const updated = {
				...trigger,
				config,
				metadata: { slack_setup: { channel_ids: ['COLD'], join_attempts: [] } },
			}
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [
				[trigger],
				[buildWorkspaceMember()],
				[{ enabled: trigger.enabled }],
			]
			mockResults.update = [updated]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { type: 'event', config }),
			)

			expect(res.status).toBe(200)
			expect(runSlackTriggerSetupMock).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ triggerId: trigger.id, channelIds: [] }),
			)
		})

		// The counterpart guard: an event trigger that never had `slack_setup`
		// must not reach the service just because it has no channels, or every
		// non-Slack event trigger would write metadata and an events row on
		// every save.
		it('does not fire runSlackTriggerSetup for an event trigger with no channels and no prior setup', async () => {
			const config = { entity_type: 'object', action: 'created', conditions: [] }
			const trigger = buildTrigger({ workspaceId: wsId, type: 'event', name: 'Objects' })
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [
				[trigger],
				[buildWorkspaceMember()],
				[{ enabled: trigger.enabled }],
			]
			mockResults.update = [{ ...trigger, config, metadata: null }]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { type: 'event', config }),
			)

			expect(res.status).toBe(200)
			expect(runSlackTriggerSetupMock).not.toHaveBeenCalled()
		})

		// PR D — the resume UX sends `clear_auto_paused: true` alongside the
		// enabled-flip. AC requires the field is REMOVED (not just skipped) so
		// the next `member_left_channel` pass captures a fresh
		// `previous_enabled`; assert both the removal and that PR B's
		// `slack_setup` sibling key survives the merge.
		it('strips metadata.auto_paused on PATCH with clear_auto_paused=true; preserves sibling slack_setup', async () => {
			const slackSetup = {
				channel_ids: ['C1'],
				join_attempts: [
					{ channel_id: 'C1', status: 'joined', attempted_at: '2026-08-30T12:00:00Z' },
				],
				last_setup_at: '2026-08-30T12:00:00Z',
			}
			const trigger = buildTrigger({
				enabled: false,
				metadata: {
					slack_setup: slackSetup,
					auto_paused: {
						reason: 'slack_member_left',
						channel_id: 'CKICKED',
						paused_at: '2026-08-30T14:00:00Z',
						previous_enabled: true,
					},
				},
			})
			const { app, mockResults, calls } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [
				[trigger],
				[buildWorkspaceMember()],
				[{ enabled: trigger.enabled }],
			]
			mockResults.update = [{ ...trigger, enabled: true, metadata: { slack_setup: slackSetup } }]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, {
					enabled: true,
					clear_auto_paused: true,
				}),
			)

			expect(res.status).toBe(200)
			const setArg = calls.updates[0] as Record<string, unknown>
			expect(setArg.enabled).toBe(true)
			// The removal is a single-statement `metadata - 'auto_paused'` rather
			// than a spread of the row read before the transaction — that read is
			// already stale by UPDATE time, so spreading it would clobber a
			// `slack_setup` written concurrently by the setup service. Decode the
			// expression to assert which key is dropped; that the sibling actually
			// survives is a Postgres semantic, proven in
			// `integration/slack-trigger-metadata.test.ts`.
			expect(readMetadataSql(setArg.metadata)).toEqual({ key: 'auto_paused' })
		})
	})

	describe('DELETE /api/triggers/:id', () => {
		it('returns 200 when deleted', async () => {
			const trigger = buildTrigger()
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			mockResults.selectQueue = [[trigger], [buildWorkspaceMember()]]

			const res = await app.request(jsonDelete(`/api/triggers/${trigger.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.deleted).toBe(true)
		})

		it('returns 404 when trigger not found', async () => {
			const { app } = createTestApp(triggersRoutes, '/api/triggers')

			const res = await app.request(
				jsonDelete('/api/triggers/00000000-0000-0000-0000-000000000099'),
			)

			expect(res.status).toBe(404)
		})
	})

	describe('Workspace membership enforcement', () => {
		it('PATCH /:id returns 404 when actor is not a workspace member', async () => {
			const trigger = buildTrigger()
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			// Trigger found, but membership check returns empty
			mockResults.selectQueue = [[trigger], []]

			const res = await app.request(
				jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { name: 'Updated' }),
			)
			expect(res.status).toBe(404)
		})

		it('DELETE /:id returns 404 when actor is not a workspace member', async () => {
			const trigger = buildTrigger()
			const { app, mockResults } = createTestApp(triggersRoutes, '/api/triggers')
			// Trigger found, but membership check returns empty
			mockResults.selectQueue = [[trigger], []]

			const res = await app.request(jsonDelete(`/api/triggers/${trigger.id}`))
			expect(res.status).toBe(404)
		})
	})
})
