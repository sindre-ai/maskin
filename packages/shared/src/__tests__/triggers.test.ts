import { describe, expect, it } from 'vitest'
import {
	batchWindowError,
	conditionOperatorSchema,
	createTriggerSchema,
	cronConfigSchema,
	cronScopeSchema,
	eventConfigSchema,
	publishSettingsSchema,
	reminderConfigSchema,
	signupSyncSettingsSchema,
	triggerConditionSchema,
	triggerParamsSchema,
	triggerTypeSchema,
	updateTriggerSchema,
} from '../schemas/triggers'

const uuid = '550e8400-e29b-41d4-a716-446655440000'

describe('triggerTypeSchema', () => {
	it('accepts cron, event, reminder', () => {
		expect(triggerTypeSchema.parse('cron')).toBe('cron')
		expect(triggerTypeSchema.parse('event')).toBe('event')
		expect(triggerTypeSchema.parse('reminder')).toBe('reminder')
	})

	it('rejects unknown types', () => {
		expect(() => triggerTypeSchema.parse('webhook')).toThrow()
	})
})

describe('trigger model', () => {
	it('keeps the model on every trigger type instead of stripping it', () => {
		const model = 'claude-haiku-4-5-20251001'
		expect(cronConfigSchema.parse({ expression: '0 * * * *', model }).model).toBe(model)
		expect(eventConfigSchema.parse({ entity_type: 'task', action: 'created', model }).model).toBe(
			model,
		)
		expect(
			reminderConfigSchema.parse({ scheduled_at: '2026-12-10T09:00:00.000Z', model }).model,
		).toBe(model)
	})

	it('trims it, treats it as optional and refuses an empty one', () => {
		expect(cronConfigSchema.parse({ expression: '0 * * * *', model: ' m ' }).model).toBe('m')
		expect(cronConfigSchema.parse({ expression: '0 * * * *' }).model).toBeUndefined()
		expect(() => cronConfigSchema.parse({ expression: '0 * * * *', model: '  ' })).toThrow()
	})

	it('survives create and update parsing', () => {
		const created = createTriggerSchema.parse({
			name: 'T',
			type: 'cron',
			config: { expression: '0 * * * *', model: 'm' },
			action_prompt: 'p',
			target_actor_id: uuid,
		})
		expect(created.config).toMatchObject({ model: 'm' })
		const updated = updateTriggerSchema.parse({
			type: 'event',
			config: { entity_type: 'task', action: 'created', model: 'm' },
		})
		expect(updated.config).toMatchObject({ model: 'm' })
	})
})

describe('cronConfigSchema', () => {
	it('accepts expression string', () => {
		const result = cronConfigSchema.parse({ expression: '0 * * * *' })
		expect(result.expression).toBe('0 * * * *')
	})

	it('rejects missing expression', () => {
		expect(() => cronConfigSchema.parse({})).toThrow()
	})

	it('accepts an optional scope filter', () => {
		const result = cronConfigSchema.parse({
			expression: '0 3 * * 1',
			scope: {
				entity_type: 'knowledge',
				metadata_eq: { doc_type: 'profile' },
				metadata_before_now: 'review_by',
			},
		})
		expect(result.scope?.entity_type).toBe('knowledge')
		expect(result.scope?.metadata_eq?.doc_type).toBe('profile')
		expect(result.scope?.metadata_before_now).toBe('review_by')
	})
})

describe('cronConfigSchema skip_when_idle', () => {
	it('accepts the opt-in flag and keeps it', () => {
		const result = cronConfigSchema.parse({ expression: '0 9 * * *', skip_when_idle: true })
		expect(result.skip_when_idle).toBe(true)
	})

	it('leaves the flag unset when absent', () => {
		expect(cronConfigSchema.parse({ expression: '0 9 * * *' }).skip_when_idle).toBeUndefined()
	})

	it('rejects a non-boolean flag', () => {
		expect(() =>
			cronConfigSchema.parse({ expression: '0 9 * * *', skip_when_idle: 'yes' }),
		).toThrow()
	})
})

describe('cronConfigSchema skip_when_nothing_due', () => {
	it('accepts the opt-in flag and keeps it', () => {
		const result = cronConfigSchema.parse({ expression: '0 9 * * *', skip_when_nothing_due: true })
		expect(result.skip_when_nothing_due).toBe(true)
	})

	it('leaves the flag unset when absent', () => {
		expect(
			cronConfigSchema.parse({ expression: '0 9 * * *' }).skip_when_nothing_due,
		).toBeUndefined()
	})

	it('rejects a non-boolean flag', () => {
		expect(() =>
			cronConfigSchema.parse({ expression: '0 9 * * *', skip_when_nothing_due: 'yes' }),
		).toThrow()
	})
})

describe('cronScopeSchema', () => {
	it('accepts entity_type alone', () => {
		const result = cronScopeSchema.parse({ entity_type: 'knowledge' })
		expect(result.entity_type).toBe('knowledge')
	})

	it('rejects empty entity_type', () => {
		expect(() => cronScopeSchema.parse({ entity_type: '' })).toThrow()
	})

	it('rejects an unsafe metadata_eq key', () => {
		expect(() =>
			cronScopeSchema.parse({
				entity_type: 'knowledge',
				metadata_eq: { "doc'type": 'profile' },
			}),
		).toThrow()
	})

	it('rejects an unsafe metadata_before_now field name', () => {
		expect(() =>
			cronScopeSchema.parse({
				entity_type: 'knowledge',
				metadata_before_now: '2024_target',
			}),
		).toThrow()
	})
})

describe('eventConfigSchema', () => {
	it('accepts required fields', () => {
		const result = eventConfigSchema.parse({ entity_type: 'task', action: 'created' })
		expect(result.entity_type).toBe('task')
		expect(result.action).toBe('created')
	})

	it('accepts optional filter, conditions, status fields', () => {
		const result = eventConfigSchema.parse({
			entity_type: 'task',
			action: 'updated',
			filter: { priority: 'high' },
			conditions: [{ field: 'status', operator: 'equals', value: 'done' }],
			from_status: 'todo',
			to_status: 'done',
		})
		expect(result.from_status).toBe('todo')
		expect(result.conditions).toHaveLength(1)
	})
})

describe('reminderConfigSchema', () => {
	it('accepts ISO datetime string', () => {
		const result = reminderConfigSchema.parse({ scheduled_at: '2025-06-15T10:00:00Z' })
		expect(result.scheduled_at).toBe('2025-06-15T10:00:00Z')
	})

	it('rejects non-datetime string', () => {
		expect(() => reminderConfigSchema.parse({ scheduled_at: 'tomorrow' })).toThrow()
	})

	it('rejects missing scheduled_at', () => {
		expect(() => reminderConfigSchema.parse({})).toThrow()
	})
})

describe('conditionOperatorSchema', () => {
	const operators = [
		'equals',
		'not_equals',
		'greater_than',
		'less_than',
		'before',
		'after',
		'within_days',
		'is_set',
		'is_not_set',
		'contains',
	]

	for (const op of operators) {
		it(`accepts ${op}`, () => {
			expect(conditionOperatorSchema.parse(op)).toBe(op)
		})
	}

	it('rejects unknown operator', () => {
		expect(() => conditionOperatorSchema.parse('matches')).toThrow()
	})
})

describe('triggerConditionSchema', () => {
	it('accepts field and operator', () => {
		const result = triggerConditionSchema.parse({ field: 'status', operator: 'equals' })
		expect(result.field).toBe('status')
	})

	it('accepts optional value', () => {
		const result = triggerConditionSchema.parse({
			field: 'status',
			operator: 'equals',
			value: 'done',
		})
		expect(result.value).toBe('done')
	})

	it('rejects missing field', () => {
		expect(() => triggerConditionSchema.parse({ operator: 'equals' })).toThrow()
	})

	it('rejects missing operator', () => {
		expect(() => triggerConditionSchema.parse({ field: 'status' })).toThrow()
	})
})

describe('createTriggerSchema', () => {
	it('accepts cron trigger', () => {
		const result = createTriggerSchema.parse({
			type: 'cron',
			name: 'Daily check',
			action_prompt: 'Check tasks',
			target_actor_id: uuid,
			config: { expression: '0 0 * * *' },
		})
		expect(result.type).toBe('cron')
		expect(result.enabled).toBe(true)
	})

	it('accepts event trigger', () => {
		const result = createTriggerSchema.parse({
			type: 'event',
			name: 'On task created',
			action_prompt: 'Process task',
			target_actor_id: uuid,
			config: { entity_type: 'task', action: 'created' },
		})
		expect(result.type).toBe('event')
	})

	it('accepts reminder trigger', () => {
		const result = createTriggerSchema.parse({
			type: 'reminder',
			name: 'Review reminder',
			action_prompt: 'Review bets',
			target_actor_id: uuid,
			config: { scheduled_at: '2025-06-15T10:00:00Z' },
		})
		expect(result.type).toBe('reminder')
	})

	it('defaults enabled to true', () => {
		const result = createTriggerSchema.parse({
			type: 'cron',
			name: 'Test',
			action_prompt: 'Do',
			target_actor_id: uuid,
			config: { expression: '* * * * *' },
		})
		expect(result.enabled).toBe(true)
	})

	it('accepts enabled as false', () => {
		const result = createTriggerSchema.parse({
			type: 'cron',
			name: 'Test',
			action_prompt: 'Do',
			target_actor_id: uuid,
			config: { expression: '* * * * *' },
			enabled: false,
		})
		expect(result.enabled).toBe(false)
	})

	it('rejects missing name', () => {
		expect(() =>
			createTriggerSchema.parse({
				type: 'cron',
				action_prompt: 'Do',
				target_actor_id: uuid,
				config: { expression: '* * * * *' },
			}),
		).toThrow()
	})

	it('rejects invalid type', () => {
		expect(() =>
			createTriggerSchema.parse({
				type: 'webhook',
				name: 'Test',
				action_prompt: 'Do',
				target_actor_id: uuid,
				config: {},
			}),
		).toThrow()
	})

	it('rejects cron trigger with event config', () => {
		expect(() =>
			createTriggerSchema.parse({
				type: 'cron',
				name: 'Test',
				action_prompt: 'Do',
				target_actor_id: uuid,
				config: { entity_type: 'task', action: 'created' },
			}),
		).toThrow()
	})
})

describe('updateTriggerSchema', () => {
	it('accepts empty object', () => {
		expect(updateTriggerSchema.parse({})).toEqual({})
	})

	it('accepts partial fields', () => {
		const result = updateTriggerSchema.parse({ name: 'Updated', enabled: false })
		expect(result.name).toBe('Updated')
		expect(result.enabled).toBe(false)
	})

	it('rejects empty name', () => {
		expect(() => updateTriggerSchema.parse({ name: '' })).toThrow()
	})
})

describe('triggerParamsSchema', () => {
	it('accepts valid uuid', () => {
		expect(triggerParamsSchema.parse({ id: uuid }).id).toBe(uuid)
	})

	it('rejects non-uuid', () => {
		expect(() => triggerParamsSchema.parse({ id: 'abc' })).toThrow()
	})
})

describe('batch_window_seconds', () => {
	const base = { entity_type: 'company', action: 'created' }

	it('is optional and kept on an event config', () => {
		expect(eventConfigSchema.parse(base).batch_window_seconds).toBeUndefined()
		expect(
			eventConfigSchema.parse({ ...base, batch_window_seconds: 300 }).batch_window_seconds,
		).toBe(300)
	})

	it('rejects a window that is too short, too long or not whole seconds', () => {
		for (const bad of [0, 29, 3601, 90.5, -60]) {
			expect(() => eventConfigSchema.parse({ ...base, batch_window_seconds: bad })).toThrow()
		}
	})

	it('batchWindowError allows event triggers and rejects other types and item_driver', () => {
		expect(batchWindowError('event', { ...base, batch_window_seconds: 300 })).toBeNull()
		expect(batchWindowError('event', base)).toBeNull()
		expect(
			batchWindowError('cron', { expression: '* * * * *', batch_window_seconds: 300 }),
		).toMatch(/event triggers/)
		expect(
			batchWindowError('event', { ...base, target: 'item_driver', batch_window_seconds: 300 }),
		).toMatch(/driver/)
	})
})

describe('cronConfigSchema handler actions', () => {
	const flow = '550e8400-e29b-41d4-a716-446655440001'
	const linkSettings = { flow_id: flow, entity_type: 'company', status: 'new' }

	it("keeps today's configs valid: no action_kind means a session", () => {
		const result = cronConfigSchema.parse({ expression: '0 * * * *' })
		expect(result.action_kind).toBeUndefined()
		expect(result.handler).toBeUndefined()
	})

	it('accepts a handler action with valid settings', () => {
		const result = cronConfigSchema.parse({
			expression: '0 * * * *',
			action_kind: 'handler',
			handler: 'link_flow_pool',
			handler_settings: { ...linkSettings, metadata_eq: { source: 'import' }, limit: 200 },
		})
		expect(result.handler).toBe('link_flow_pool')
	})

	it('accepts handler_then_session', () => {
		expect(() =>
			cronConfigSchema.parse({
				expression: '0 * * * *',
				action_kind: 'handler_then_session',
				handler: 'link_flow_pool',
				handler_settings: linkSettings,
			}),
		).not.toThrow()
	})

	it('rejects a handler name that is not in the fixed list', () => {
		expect(() =>
			cronConfigSchema.parse({
				expression: '0 * * * *',
				action_kind: 'handler',
				handler: 'run_my_script',
				handler_settings: {},
			}),
		).toThrow()
	})

	it('rejects a handler action with no handler', () => {
		expect(() =>
			cronConfigSchema.parse({ expression: '0 * * * *', action_kind: 'handler' }),
		).toThrow()
	})

	it('rejects settings the handler cannot use', () => {
		const base = { expression: '0 * * * *', action_kind: 'handler', handler: 'link_flow_pool' }
		expect(() => cronConfigSchema.parse({ ...base, handler_settings: {} })).toThrow()
		expect(() =>
			cronConfigSchema.parse({ ...base, handler_settings: { ...linkSettings, flow_id: 'nope' } }),
		).toThrow()
		expect(() =>
			cronConfigSchema.parse({ ...base, handler_settings: { ...linkSettings, limit: 100000 } }),
		).toThrow()
		expect(() =>
			cronConfigSchema.parse({
				...base,
				handler_settings: { ...linkSettings, metadata_eq: { "a'b": 'x' } },
			}),
		).toThrow()
	})

	it('rejects a handler on a session trigger', () => {
		expect(() =>
			cronConfigSchema.parse({
				expression: '0 * * * *',
				handler: 'link_flow_pool',
				handler_settings: linkSettings,
			}),
		).toThrow()
	})

	it('rejects a scope next to a handler: the handler finds the work', () => {
		expect(() =>
			cronConfigSchema.parse({
				expression: '0 * * * *',
				action_kind: 'handler',
				handler: 'link_flow_pool',
				handler_settings: linkSettings,
				scope: { entity_type: 'company' },
			}),
		).toThrow()
	})
})

describe('cronConfigSchema code handlers for sign-up sync and publishing', () => {
	const id = (n: number) => `550e8400-e29b-41d4-a716-4466554400${String(n).padStart(2, '0')}`
	const signup = {
		workspaceId: id(1),
		actorId: id(2),
		projectId: '12345',
		activationLoopId: id(3),
		salesLoopId: id(4),
	}
	const publish = {
		workspaceId: id(1),
		actorId: id(2),
		loopId: id(5),
		accountOwners: { sebk_personal: id(6) },
		linkedinIdentities: { sebk_personal: 'sebk' },
	}
	const config = (handler: string, handler_settings: Record<string, unknown>) => ({
		expression: '30 8 * * 1-5',
		action_kind: 'handler_then_session',
		handler,
		handler_settings,
	})

	it('accepts both handlers with their settings', () => {
		expect(() => cronConfigSchema.parse(config('posthog_signup_sync', signup))).not.toThrow()
		expect(() => cronConfigSchema.parse(config('publish_due_posts', publish))).not.toThrow()
	})

	it('rejects settings that are missing or wrong, so a broken trigger cannot be saved', () => {
		expect(() => cronConfigSchema.parse(config('posthog_signup_sync', {}))).toThrow()
		expect(() =>
			cronConfigSchema.parse(config('posthog_signup_sync', { ...signup, projectId: 'abc' })),
		).toThrow()
		expect(() => cronConfigSchema.parse(config('publish_due_posts', {}))).toThrow()
		expect(() =>
			cronConfigSchema.parse(config('publish_due_posts', { ...publish, loopId: 'nope' })),
		).toThrow()
	})

	it('fills in the defaults the handlers rely on', () => {
		expect(signupSyncSettingsSchema.parse(signup)).toMatchObject({
			keyName: 'PostHog',
			windowHours: 36,
			ownerActors: {},
		})
		expect(publishSettingsSchema.parse(publish)).toMatchObject({
			timeZone: 'Europe/Copenhagen',
			limit: 30,
		})
	})
})
