import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { type AliasHarness, startAliasHarness } from './helpers/alias-harness'

// Importing ../server runs its stdio entry point; the harness builds its own
// server over an in-memory transport, so the stdio one is an inert stand-in.
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
	StdioServerTransport: class {
		onmessage?: unknown
		onclose?: unknown
		onerror?: unknown
		async start() {}
		async send() {}
		async close() {}
	},
}))

const AGENT = '11111111-1111-4111-8111-111111111111'
const FLOW = '22222222-2222-4222-8222-222222222222'
const CRON_TRIGGER = '33333333-3333-4333-8333-333333333333'
const EVENT_TRIGGER = '44444444-4444-4444-8444-444444444444'

const SETTINGS = { flow_id: FLOW, entity_type: 'task', status: 'in_progress' }

const cron = {
	id: CRON_TRIGGER,
	name: 'Pull sweep',
	type: 'cron',
	config: { expression: '0 * * * *', skip_when_idle: true },
	targetActorId: AGENT,
	enabled: true,
	actionPrompt: 'Look at the stalled tasks.',
}
const handlerCron = {
	...cron,
	config: {
		expression: '0 * * * *',
		action_kind: 'handler_then_session',
		handler: 'link_flow_pool',
		handler_settings: SETTINGS,
	},
}
const event = {
	id: EVENT_TRIGGER,
	name: 'On task',
	type: 'event',
	config: { entity_type: 'task', action: 'created' },
	targetActorId: AGENT,
	enabled: true,
	actionPrompt: 'Sort it.',
}

describe('create_trigger and update_trigger handler arguments over the real MCP transport', () => {
	let harness: AliasHarness

	beforeAll(async () => {
		harness = await startAliasHarness({
			respond: ({ method, path }) => {
				if (path.startsWith('/api/actors')) return [{ id: AGENT, name: 'Developer' }]
				if (path === `/api/triggers/${EVENT_TRIGGER}`) return event
				if (path === `/api/triggers/${CRON_TRIGGER}` && method === 'GET') return cron
				return handlerCron
			},
		})
	})

	afterAll(async () => {
		await harness.close()
	})

	const written = (
		outcome: { requests: Array<{ method: string; body: unknown }> },
		method: string,
	) =>
		outcome.requests.find((r) => r.method === method)?.body as {
			config?: Record<string, unknown>
		}

	it('puts the action kind, handler and settings in the config of a new cron trigger', async () => {
		const outcome = await harness.call('create_trigger', {
			name: 'Pull sweep',
			type: 'cron',
			config: { expression: '0 * * * *' },
			action_prompt: 'Look at the stalled tasks.',
			target_actor_id: AGENT,
			action_kind: 'handler_then_session',
			handler: 'link_flow_pool',
			handler_settings: SETTINGS,
		})
		expect(outcome.isError).toBe(false)
		expect(written(outcome, 'POST').config).toEqual({
			expression: '0 * * * *',
			action_kind: 'handler_then_session',
			handler: 'link_flow_pool',
			handler_settings: SETTINGS,
		})
		const saved = JSON.parse(outcome.text) as { trigger: Record<string, unknown> }
		expect(saved.trigger.action_kind).toBe('handler_then_session')
		expect(saved.trigger.handler).toBe('link_flow_pool')
	})

	it('refuses a handler name that is not on the list and names the valid ones', async () => {
		const outcome = await harness.call('create_trigger', {
			name: 'Pull sweep',
			type: 'cron',
			config: { expression: '0 * * * *' },
			action_prompt: 'x',
			target_actor_id: AGENT,
			action_kind: 'handler',
			handler: 'run_my_script',
		})
		expect(outcome.isError).toBe(true)
		expect(outcome.text).toContain('link_flow_pool')
		expect(outcome.text).toContain('publish_due_posts')
		expect(outcome.requests.filter((r) => r.method === 'POST')).toHaveLength(0)
	})

	it('refuses a handler on an event trigger and on a one-off', async () => {
		const onEvent = await harness.call('create_trigger', {
			name: 'On task',
			type: 'event',
			config: { entity_type: 'task', action: 'created' },
			action_prompt: 'x',
			target_actor_id: AGENT,
			action_kind: 'handler',
			handler: 'link_flow_pool',
		})
		expect(onEvent.isError).toBe(true)
		expect(onEvent.text).toContain('cron')
		const oneOff = await harness.call('create_trigger', {
			name: 'Once',
			run_at: new Date(Date.now() + 3_600_000).toISOString(),
			action_prompt: 'x',
			target_actor_id: AGENT,
			action_kind: 'handler',
			handler: 'link_flow_pool',
		})
		expect(oneOff.isError).toBe(true)
	})

	it('adds a handler to a stored cron config and keeps its other settings', async () => {
		const outcome = await harness.call('update_trigger', {
			id: CRON_TRIGGER,
			action_kind: 'handler',
			handler: 'link_flow_pool',
			handler_settings: SETTINGS,
		})
		expect(outcome.isError).toBe(false)
		expect(written(outcome, 'PATCH').config).toEqual({
			expression: '0 * * * *',
			skip_when_idle: true,
			action_kind: 'handler',
			handler: 'link_flow_pool',
			handler_settings: SETTINGS,
		})
	})

	it('goes back to starting the agent with action_kind session', async () => {
		const outcome = await harness.call('update_trigger', {
			id: CRON_TRIGGER,
			action_kind: 'session',
		})
		expect(outcome.isError).toBe(false)
		expect(written(outcome, 'PATCH').config).toEqual({
			expression: '0 * * * *',
			skip_when_idle: true,
		})
	})

	it('refuses a handler on a stored event trigger', async () => {
		const outcome = await harness.call('update_trigger', {
			id: EVENT_TRIGGER,
			action_kind: 'handler',
			handler: 'link_flow_pool',
		})
		expect(outcome.isError).toBe(true)
		expect(outcome.requests.filter((r) => r.method === 'PATCH')).toHaveLength(0)
	})
})
