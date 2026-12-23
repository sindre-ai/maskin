import { OpenAPIHono } from '@hono/zod-openapi'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ViewerReadOnlyError } from '../../lib/workspace-auth'
import { jsonRequest } from '../helpers'
import { createTestContext, withTestEnv } from '../setup'

vi.mock('../../lib/analytics/eu-only-events', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/analytics/eu-only-events')>()),
	trackEuOnlyCallRefused: vi.fn(),
}))

const { default: transcriptionsRoutes } = await import('../../routes/transcriptions')
const { trackEuOnlyCallRefused } = await import('../../lib/analytics/eu-only-events')
const { EU_ONLY_AUDIO_MESSAGE } = await import('../../lib/eu-only-llm')

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001'

// authMiddleware puts the caller's role on the context when X-Workspace-Id is
// sent; the test app stands in for that with an X-Test-Role header, and sends
// X-Workspace-Id too because the route reads it for the spend event.
function post(body: unknown, role: string | null = 'member', workspaceSettings?: unknown) {
	const app = new OpenAPIHono()
	const { db, mockResults } = createTestContext()
	if (workspaceSettings) mockResults.select = [{ settings: workspaceSettings }]
	withTestEnv(app as never, db)
	app.use('*', async (c, next) => {
		const testRole = c.req.header('X-Test-Role')
		if (testRole) c.set('workspaceRole' as never, testRole as never)
		await next()
	})
	app.onError((err, c) =>
		c.json({ error: err.message }, err instanceof ViewerReadOnlyError ? 403 : 500),
	)
	app.route('/api/transcriptions', transcriptionsRoutes as never)
	return app.request(
		jsonRequest(
			'POST',
			'/api/transcriptions',
			body,
			role ? { 'X-Test-Role': role, 'X-Workspace-Id': WORKSPACE_ID } : {},
		),
	)
}

beforeEach(() => {
	vi.mocked(trackEuOnlyCallRefused).mockClear()
	vi.stubEnv('MASKIN_FALLBACK_OPENROUTER_KEY', 'test-key')
	vi.stubEnv('MASKIN_TRANSCRIPTION_MODEL', '')
})

afterEach(() => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
})

describe('POST /api/transcriptions', () => {
	it('sends the WAV to the MAI-Transcribe 2 model on OpenRouter and returns the text', async () => {
		const fetchMock = vi.fn(async () => Response.json({ text: ' hello world ' }))
		vi.stubGlobal('fetch', fetchMock)

		const res = await post({ audio: 'QUJD' })

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ text: 'hello world' })
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
		expect(url).toBe('https://openrouter.ai/api/v1/audio/transcriptions')
		expect(JSON.parse(String(init.body))).toEqual({
			model: 'microsoft/mai-transcribe-2',
			input_audio: { data: 'QUJD', format: 'wav' },
		})
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-key')
	})

	it('honours MASKIN_TRANSCRIPTION_MODEL', async () => {
		vi.stubEnv('MASKIN_TRANSCRIPTION_MODEL', 'mistralai/voxtral-mini-transcribe-3-0')
		const fetchMock = vi.fn(async () => Response.json({ text: 'x' }))
		vi.stubGlobal('fetch', fetchMock)

		await post({ audio: 'QUJD' })

		const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
		expect(JSON.parse(String(init.body)).model).toBe('mistralai/voxtral-mini-transcribe-3-0')
	})

	it('honours MASKIN_TRANSCRIPTION_BASE_URL for EU in-region routing', async () => {
		vi.stubEnv('MASKIN_TRANSCRIPTION_BASE_URL', 'https://eu.openrouter.ai/api/')
		const fetchMock = vi.fn(async () => Response.json({ text: 'x' }))
		vi.stubGlobal('fetch', fetchMock)

		await post({ audio: 'QUJD' })

		const [url] = fetchMock.mock.calls[0] as unknown as [string]
		expect(url).toBe('https://eu.openrouter.ai/api/v1/audio/transcriptions')
	})

	it('400s when the audio is missing', async () => {
		const res = await post({})
		expect(res.status).toBe(400)
	})

	it('400s without the workspace header', async () => {
		const res = await post({ audio: 'QUJD' }, null)
		expect(res.status).toBe(400)
	})

	it('refuses a read-only viewer', async () => {
		const res = await post({ audio: 'QUJD' }, 'viewer')
		expect(res.status).toBe(403)
	})

	it('500s when no OpenRouter key is configured', async () => {
		vi.stubEnv('MASKIN_FALLBACK_OPENROUTER_KEY', '')
		const res = await post({ audio: 'QUJD' })
		expect(res.status).toBe(500)
	})

	it('502s when the provider fails with another status', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('boom', { status: 500 })),
		)
		const res = await post({ audio: 'QUJD' })
		expect(res.status).toBe(502)
		expect((await res.json()).error.message).toBe('Transcription failed (speech provider error)')
	})

	it.each([401, 402])(
		'503s with an account or key message when the provider says %i',
		async (status) => {
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => new Response('no credit', { status })),
			)
			const res = await post({ audio: 'QUJD' })
			expect(res.status).toBe(503)
			expect((await res.json()).error.message).toBe(
				'Transcription is not available on this server (speech provider account or key problem)',
			)
		},
	)

	it('504s when the request to the provider times out or throws', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				throw new DOMException('The operation timed out', 'TimeoutError')
			}),
		)
		const res = await post({ audio: 'QUJD' })
		expect(res.status).toBe(504)
		expect((await res.json()).error.message).toBe('Transcription timed out, try again')
	})

	it('429s when the provider rate limits', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('slow down', { status: 429 })),
		)
		const res = await post({ audio: 'QUJD' })
		expect(res.status).toBe(429)
	})

	describe('EU-only workspace', () => {
		const euOnlySettings = {
			custom_llm: {
				enabled: true,
				eu_only: true,
				api_key: 'sealed',
				model: 'eu.anthropic.claude-sonnet-4-5',
			},
		}

		it('refuses dictation with a plain message and never calls OpenRouter, even with every key set', async () => {
			vi.stubEnv('MASKIN_FALLBACK_OPENROUTER_KEY', 'test-key')
			vi.stubEnv('MASKIN_TRANSCRIPTION_BASE_URL', 'https://eu.openrouter.ai/api')
			const fetchMock = vi.fn(async () => Response.json({ text: 'leaked' }))
			vi.stubGlobal('fetch', fetchMock)

			const res = await post({ audio: 'QUJD' }, 'member', euOnlySettings)

			expect(res.status).toBe(403)
			expect((await res.json()).error.message).toBe(EU_ONLY_AUDIO_MESSAGE)
			expect(fetchMock).not.toHaveBeenCalled()
			expect(trackEuOnlyCallRefused).toHaveBeenCalledWith({
				workspaceId: WORKSPACE_ID,
				surface: 'transcription',
				reason: 'no_eu_route',
			})
		})

		it('still transcribes when the endpoint is on but EU-only is off', async () => {
			const fetchMock = vi.fn(async () => Response.json({ text: 'ok' }))
			vi.stubGlobal('fetch', fetchMock)

			const res = await post({ audio: 'QUJD' }, 'member', {
				custom_llm: { enabled: true, eu_only: false },
			})

			expect(res.status).toBe(200)
			expect(fetchMock).toHaveBeenCalledTimes(1)
			expect(trackEuOnlyCallRefused).not.toHaveBeenCalled()
		})
	})
})
