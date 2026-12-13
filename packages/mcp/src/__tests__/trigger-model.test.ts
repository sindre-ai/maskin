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
const TRIGGER = '33333333-3333-4333-8333-333333333333'
const HAIKU = 'claude-haiku-4-5-20251001'

const stored = {
	id: TRIGGER,
	name: 'Sort insights',
	type: 'cron',
	config: { expression: '0 * * * *', skip_when_idle: true, model: 'claude-opus-5-5' },
	targetActorId: AGENT,
	enabled: true,
	actionPrompt: 'Sort the new insights.',
	createdAt: '2026-12-01T07:00:00.000Z',
}

describe('create_trigger and update_trigger model over the real MCP transport', () => {
	let harness: AliasHarness

	beforeAll(async () => {
		harness = await startAliasHarness({
			respond: ({ path }) => {
				if (path.startsWith('/api/actors')) return [{ id: AGENT, name: 'Prospector' }]
				return stored
			},
		})
	})

	afterAll(async () => {
		await harness.close()
	})

	const write = (outcome: { requests: Array<{ method: string; body: unknown }> }, method: string) =>
		outcome.requests.find((r) => r.method === method)?.body as {
			config?: Record<string, unknown>
		}

	it('puts the model in the config of a new cron trigger', async () => {
		const outcome = await harness.call('create_trigger', {
			name: 'Sort insights',
			type: 'cron',
			config: { expression: '0 * * * *' },
			action_prompt: 'Sort the new insights.',
			target_actor_id: AGENT,
			model: HAIKU,
		})
		expect(outcome.isError).toBe(false)
		expect(write(outcome, 'POST').config).toEqual({ expression: '0 * * * *', model: HAIKU })
	})

	it('puts the model in the config of a one-off reminder too', async () => {
		const runAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
		const outcome = await harness.call('create_trigger', {
			name: 'Sort once',
			run_at: runAt,
			action_prompt: 'Sort the new insights.',
			target_actor_id: AGENT,
			model: HAIKU,
		})
		expect(outcome.isError).toBe(false)
		expect(write(outcome, 'POST').config).toEqual({ scheduled_at: runAt, model: HAIKU })
	})

	it('leaves the config alone when no model is given', async () => {
		const outcome = await harness.call('create_trigger', {
			name: 'Sort insights',
			type: 'cron',
			config: { expression: '0 * * * *' },
			action_prompt: 'Sort the new insights.',
			target_actor_id: AGENT,
		})
		expect(write(outcome, 'POST').config).toEqual({ expression: '0 * * * *' })
	})

	it('changes only the model of a stored config, keeping its other settings', async () => {
		const outcome = await harness.call('update_trigger', { id: TRIGGER, model: HAIKU })
		expect(outcome.isError).toBe(false)
		expect(write(outcome, 'PATCH').config).toEqual({
			expression: '0 * * * *',
			skip_when_idle: true,
			model: HAIKU,
		})
	})

	it('clears the model with an empty string', async () => {
		const outcome = await harness.call('update_trigger', { id: TRIGGER, model: '' })
		expect(write(outcome, 'PATCH').config).toEqual({
			expression: '0 * * * *',
			skip_when_idle: true,
		})
	})
})
