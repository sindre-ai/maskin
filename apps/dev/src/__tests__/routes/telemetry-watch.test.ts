import type { Database } from '@maskin/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetPosthogEventBudgetForTesting } from '../../lib/analytics/event-budget'
import {
	__resetPosthogPrivacyForTesting,
	configurePosthogPrivacy,
} from '../../lib/analytics/posthog'
import { jsonRequest } from '../helpers'
import { createTestApp } from '../setup'

// POST /api/telemetry/watch runs the real capture function (PostHog is a stubbed fetch). The watch
// has its own route and its own list of events, so its events carry surface watch, never iphone.
const { default: telemetryClientRoutes, resetClientTelemetryLimiterForTests } = await import(
	'../../routes/telemetry-client'
)

const wsId = '00000000-0000-0000-0000-000000000001'
const actorId = '00000000-0000-0000-0000-0000000000a1'

function privacyDb(settings: unknown): Database {
	return {
		select: () => ({
			from: () => ({ where: () => ({ limit: async () => [{ settings }] }) }),
		}),
	} as unknown as Database
}

function event(name: string, properties: Record<string, unknown>) {
	return { name, properties, occurred_at: new Date().toISOString() }
}

// The five moments of the wrist, as the watch sends them.
const FIVE = [
	event('watch_answer_spoken', {
		setting: 'when_i_spoke',
		spoken_words: 35,
		answer_words: 120,
		source: 'answer',
	}),
	event('watch_answer_stopped', { source: 'live', ms_since_speech_start: 1500 }),
	event('watch_chat_opened', { entity_id: '9f1c2e3a-0000-4000-8000-000000000001' }),
	event('watch_chat_started', { entity_id: '9f1c2e3a-0000-4000-8000-000000000002' }),
	event('watch_live_turn_completed', { turn: 2, spoken: false }),
]

let fetchMock: ReturnType<typeof vi.fn>

async function post(
	path: 'watch' | 'client',
	events: unknown[],
	options: { actorType?: string } = {},
) {
	const { app, mockResults } = createTestApp(
		telemetryClientRoutes,
		'/api/telemetry',
		actorId,
		options.actorType ?? 'human',
	)
	mockResults.select = [{ actorId }]
	const res = await app.request(
		jsonRequest('POST', `/api/telemetry/${path}`, { events }, { 'x-workspace-id': wsId }),
	)
	await new Promise((r) => setTimeout(r, 0))
	return res
}

function sent(): Array<{ event: string; properties: Record<string, unknown> }> {
	return fetchMock.mock.calls.map((call) => JSON.parse((call[1] as { body: string }).body))
}

describe('POST /api/telemetry/watch', () => {
	beforeEach(() => {
		vi.stubEnv('POSTHOG_API_KEY', 'phc_test')
		fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response)
		vi.stubGlobal('fetch', fetchMock)
		__resetPosthogEventBudgetForTesting()
		resetClientTelemetryLimiterForTests()
		configurePosthogPrivacy(privacyDb({}))
	})

	afterEach(() => {
		__resetPosthogPrivacyForTesting()
		vi.unstubAllGlobals()
		vi.unstubAllEnvs()
	})

	it('sends all five watch events once each, stamped surface watch and actor_type human', async () => {
		const res = await post('watch', FIVE)

		expect(res.status).toBe(202)
		expect(await res.json()).toEqual({ accepted: 5 })
		const bodies = sent()
		expect(bodies.map((body) => body.event)).toEqual(FIVE.map((e) => e.name))
		for (const body of bodies) {
			expect(body.properties).toMatchObject({
				surface: 'watch',
				actor_type: 'human',
				actor_id: actorId,
				workspace_id: wsId,
			})
		}
		expect(bodies[1]?.properties).toMatchObject({ source: 'live', ms_since_speech_start: 1500 })
	})

	it('still stamps the phone route surface iphone', async () => {
		const res = await post('client', [event('app_opened', {})])

		expect(res.status).toBe(202)
		expect(sent()[0]?.properties).toMatchObject({ surface: 'iphone' })
	})

	it('refuses a phone event on the watch route, and a watch event on the phone route', async () => {
		const phoneOnWatch = await post('watch', [event('app_opened', {})])
		expect(phoneOnWatch.status).toBe(400)
		expect((await phoneOnWatch.json()).error.details[0].field).toBe('events[0].name')

		const watchOnPhone = await post('client', [event('watch_chat_opened', { entity_id: 'c1' })])
		expect(watchOnPhone.status).toBe(400)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it.each([
		['a chat title', 'watch_chat_opened', { entity_id: 'c1', title: 'Quarterly plan' }],
		['an agent name', 'watch_chat_started', { entity_id: 'c1', agent_name: 'Developer' }],
		['question text', 'watch_answer_spoken', { setting: 'always', spoken_words: 1, text: 'hi' }],
		['a sentence as an id', 'watch_chat_opened', { entity_id: 'what is blocked today' }],
		['a setting that is not one', 'watch_answer_spoken', { setting: 'loud', spoken_words: 1 }],
		[
			'a negative duration',
			'watch_answer_stopped',
			{ source: 'answer', ms_since_speech_start: -5 },
		],
		[
			'a source that is not one',
			'watch_answer_stopped',
			{ source: 'phone', ms_since_speech_start: 5 },
		],
		['a turn that is not a number', 'watch_live_turn_completed', { turn: 'two', spoken: true }],
	])('refuses %s', async (_label, name, properties) => {
		const res = await post('watch', [event(name, properties)])

		expect(res.status).toBe(400)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('sends nothing from a batch that has one bad event in it', async () => {
		const res = await post('watch', [...FIVE, event('watch_made_up', {})])

		expect(res.status).toBe(400)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('sends nothing when the workspace has usage sharing off', async () => {
		configurePosthogPrivacy(privacyDb({ privacy: { share_usage: false } }))

		const res = await post('watch', FIVE)

		expect(res.status).toBe(202)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('refuses an agent key', async () => {
		const res = await post('watch', FIVE, { actorType: 'agent' })

		expect(res.status).toBe(403)
		expect(fetchMock).not.toHaveBeenCalled()
	})
})
