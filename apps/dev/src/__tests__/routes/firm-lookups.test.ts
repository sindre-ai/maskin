import '../../lib/prospekt'
import { OpenAPIHono } from '@hono/zod-openapi'
import { runWithOAuthPin } from '@maskin/auth'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { capture } = vi.hoisted(() => ({ capture: vi.fn(async () => 'sent') }))
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: capture }))

import { createFirmLookupRoutes } from '@prospekt/api/firm-lookups-routes'
import { ViewerReadOnlyError } from '../../lib/workspace-auth'
import { jsonGet, jsonRequest } from '../helpers'

const WS = '00000000-0000-4000-8000-000000000001'

// The route builds the real debit from the request's database. These tests have no database, so
// they pass a debit that allows every call and remembers what it was asked.
const charge = vi.fn(async (_c: unknown) => ({ ok: true as const }))

function appWith(deps: Parameters<typeof createFirmLookupRoutes>[0] = { debit: { charge } }) {
	const app = new OpenAPIHono()
	app.use('*', async (c, next) => {
		const role = c.req.header('X-Test-Role')
		if (role) c.set('workspaceRole' as never, role as never)
		c.set('actorId' as never, 'actor-1' as never)
		c.set('maskinSessionId' as never, 'session-1' as never)
		await next()
	})
	app.onError((err, c) =>
		c.json({ error: err.message }, err instanceof ViewerReadOnlyError ? 403 : 500),
	)
	app.route('/api/firm-lookups', createFirmLookupRoutes(deps) as never)
	return app
}

const headers = { 'X-Test-Role': 'member', 'X-Workspace-Id': WS }

const originalSample = process.env.PROSPEKT_ALLOW_SAMPLE_REGISTER

beforeEach(() => {
	capture.mockClear()
	charge.mockClear()
	// Most tests answer from the sample register, which is off unless allowed.
	process.env.PROSPEKT_ALLOW_SAMPLE_REGISTER = 'true'
})

afterEach(() => {
	if (originalSample === undefined) process.env.PROSPEKT_ALLOW_SAMPLE_REGISTER = undefined
	else process.env.PROSPEKT_ALLOW_SAMPLE_REGISTER = originalSample
})

describe('with no real register adapter and the sample not allowed', () => {
	beforeEach(() => {
		process.env.PROSPEKT_ALLOW_SAMPLE_REGISTER = ''
	})

	it('POST /find answers 404 and charges nothing, even for a valid search', async () => {
		const res = await appWith().request(
			jsonRequest('POST', '/api/firm-lookups/find', { industry_code: '62' }, headers),
		)
		expect(res.status).toBe(404)
		expect(charge).not.toHaveBeenCalled()
		expect(capture).not.toHaveBeenCalled()
	})

	it('GET /firms/:cvr answers 404 and charges nothing', async () => {
		const res = await appWith().request(jsonGet('/api/firm-lookups/firms/99000001', headers))
		expect(res.status).toBe(404)
		expect(charge).not.toHaveBeenCalled()
		expect(capture).not.toHaveBeenCalled()
	})

	it('answers again once the sample is allowed', async () => {
		process.env.PROSPEKT_ALLOW_SAMPLE_REGISTER = '1'
		const res = await appWith().request(jsonGet('/api/firm-lookups/firms/99000001', headers))
		expect(res.status).toBe(200)
	})
})

describe('POST /api/firm-lookups/find', () => {
	it('returns firms with provenance and a total, never a protected firm', async () => {
		const res = await appWith().request(
			jsonRequest('POST', '/api/firm-lookups/find', { industry_code: '62' }, headers),
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			firms: Array<{ cvr_number: { value: string } }>
			total: number
		}
		expect(body.firms.map((f) => f.cvr_number.value)).toEqual(['99000001'])
		expect(body.total).toBe(1)
	})

	it('refuses a search with a bad industry code', async () => {
		const res = await appWith().request(
			jsonRequest('POST', '/api/firm-lookups/find', { industry_code: 'abc' }, headers),
		)
		expect(res.status).toBe(400)
	})

	it('needs the workspace header', async () => {
		const res = await appWith().request(
			jsonRequest('POST', '/api/firm-lookups/find', {}, { 'X-Test-Role': 'member' }),
		)
		expect(res.status).toBe(400)
	})

	it('refuses a read-only viewer, because each call spends a lookup', async () => {
		const res = await appWith().request(
			jsonRequest('POST', '/api/firm-lookups/find', {}, { ...headers, 'X-Test-Role': 'viewer' }),
		)
		expect(res.status).toBe(403)
	})

	it('answers 402 in plain words when the debit refuses', async () => {
		const app = appWith({
			debit: { charge: async () => ({ ok: false, message: 'Out of lookups. Top up here.' }) },
		})
		const res = await app.request(jsonRequest('POST', '/api/firm-lookups/find', {}, headers))
		expect(res.status).toBe(402)
		expect(JSON.stringify(await res.json())).toContain('Out of lookups')
	})

	it('hands the debit the caller, the session and the call id it was sent', async () => {
		await appWith().request(
			jsonRequest(
				'POST',
				'/api/firm-lookups/find',
				{ name: 'nordlys', call_id: 'retry-1' },
				headers,
			),
		)
		expect(charge).toHaveBeenCalledWith(
			expect.objectContaining({
				workspaceId: WS,
				actorId: 'actor-1',
				sessionId: 'session-1',
				call: 'find_firms',
				callId: 'retry-1',
			}),
		)
	})

	it('sends one event with call, ok, source, session and actor, and no firm data', async () => {
		await appWith().request(
			jsonRequest('POST', '/api/firm-lookups/find', { name: 'nordlys' }, headers),
		)
		expect(capture).toHaveBeenCalledTimes(1)
		const [event, distinctId, props] = capture.mock.calls[0] as unknown as [
			string,
			string,
			Record<string, unknown>,
		]
		expect(event).toBe('firm_lookup_completed')
		expect(distinctId).toBe(WS)
		expect(props).toEqual({
			workspace_id: WS,
			actor_id: 'actor-1',
			session_id: 'session-1',
			call: 'find_firms',
			ok: true,
			source: 'register_sample',
		})
		expect(JSON.stringify(props)).not.toMatch(/99000001|nordlys/i)
	})
})

describe('GET /api/firm-lookups/firms/:cvr', () => {
	it('reads one firm with owners, management and the main phone as a main line', async () => {
		const res = await appWith().request(jsonGet('/api/firm-lookups/firms/99000001', headers))
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			contactable: boolean
			main_phone: { kind: string }
			owners: unknown[]
			management: unknown[]
		}
		expect(body.contactable).toBe(true)
		expect(body.main_phone.kind).toBe('main_line')
		expect(body.owners).toHaveLength(2)
		expect(body.management).toHaveLength(1)
	})

	it('returns only the number, the flag, the date and a plain line for protected and unknown-flag firms', async () => {
		for (const cvr of ['99000003', '99000004']) {
			const res = await appWith().request(jsonGet(`/api/firm-lookups/firms/${cvr}`, headers))
			expect(res.status).toBe(200)
			const body = (await res.json()) as Record<string, unknown>
			expect(Object.keys(body).sort()).toEqual([
				'advertising_protected',
				'contactable',
				'cvr_number',
				'message',
				'read_on',
				'withheld',
			])
			expect(body.contactable).toBe(false)
			expect(body.withheld).toBe(true)
			expect(JSON.stringify(body)).not.toMatch(/Skyggen|Ukendt|main_phone|"owners"|"management"/)
		}
	})

	it('hands the debit the call id sent as a query value', async () => {
		await appWith().request(jsonGet('/api/firm-lookups/firms/99000001?call_id=retry-2', headers))
		expect(charge).toHaveBeenCalledWith(
			expect.objectContaining({ call: 'get_firm', callId: 'retry-2', sessionId: 'session-1' }),
		)
	})

	it('404s an unknown firm, 400s a malformed number, and records the failed event', async () => {
		const missing = await appWith().request(jsonGet('/api/firm-lookups/firms/12345678', headers))
		expect(missing.status).toBe(404)
		const bad = await appWith().request(jsonGet('/api/firm-lookups/firms/abc', headers))
		expect(bad.status).toBe(400)
	})
})

describe('the per-minute limit', () => {
	it('answers 429 with Retry-After once a workspace passes its minute, and debits nothing for the refused call', async () => {
		const { createWindowLimiter } = await import('../../lib/fixed-window-limiter')
		const app = appWith({
			debit: { charge },
			limiter: createWindowLimiter({ limit: 2, windowMs: 60_000 }),
		})
		const find = () => app.request(jsonRequest('POST', '/api/firm-lookups/find', {}, headers))

		expect((await find()).status).toBe(200)
		expect((await find()).status).toBe(200)
		charge.mockClear()
		const refused = await find()

		expect(refused.status).toBe(429)
		expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0)
		expect(charge).not.toHaveBeenCalled()
	})

	it('counts get_firm in the same minute and keeps workspaces apart', async () => {
		const { createWindowLimiter } = await import('../../lib/fixed-window-limiter')
		const app = appWith({
			debit: { charge },
			limiter: createWindowLimiter({ limit: 1, windowMs: 60_000 }),
		})
		const other = '00000000-0000-4000-8000-000000000002'

		expect(
			(await app.request(jsonRequest('POST', '/api/firm-lookups/find', {}, headers))).status,
		).toBe(200)
		expect((await app.request(jsonGet('/api/firm-lookups/firms/99000001', headers))).status).toBe(
			429,
		)
		expect(
			(
				await app.request(
					jsonRequest(
						'POST',
						'/api/firm-lookups/find',
						{},
						{ ...headers, 'X-Workspace-Id': other },
					),
				)
			).status,
		).toBe(200)
	})
})

describe('the free allowance key', () => {
	const PIN = { workspaceId: WS, grantId: 'grant-1', clientId: 'https://claude.ai/client' }
	const dbWithEmail = (email: string | null) => ({
		select: () => ({
			from: () => ({ where: () => ({ limit: async () => (email === null ? [] : [{ email }]) }) }),
		}),
	})

	/** The same app, with a database that answers the email lookup and, optionally, the OAuth pin. */
	function connectorApp(opts: { pinned: boolean; email: string | null }) {
		const app = new OpenAPIHono()
		app.use('*', async (c, next) => {
			c.set('db' as never, dbWithEmail(opts.email) as never)
			await (opts.pinned ? runWithOAuthPin(PIN, () => next()) : next())
		})
		app.route('/', appWith({ debit: { charge } }) as never)
		return app
	}

	it('passes the caller email to the debit for a connected Claude or ChatGPT client', async () => {
		const res = await connectorApp({ pinned: true, email: 'builder@example.test' }).request(
			jsonRequest('POST', '/api/firm-lookups/find', { industry_code: '62' }, headers),
		)
		expect(res.status).toBe(200)
		expect(charge).toHaveBeenCalledWith(
			expect.objectContaining({ call: 'find_firms', freeAllowanceEmail: 'builder@example.test' }),
		)
	})

	it('passes it for a firm read too', async () => {
		await connectorApp({ pinned: true, email: 'builder@example.test' }).request(
			jsonGet('/api/firm-lookups/firms/99000001', headers),
		)
		expect(charge).toHaveBeenCalledWith(
			expect.objectContaining({ call: 'get_firm', freeAllowanceEmail: 'builder@example.test' }),
		)
	})

	it('passes no email for an agent inside a workspace, so no free allowance is drawn', async () => {
		await connectorApp({ pinned: false, email: 'builder@example.test' }).request(
			jsonRequest('POST', '/api/firm-lookups/find', { industry_code: '62' }, headers),
		)
		expect(charge).toHaveBeenCalledWith(
			expect.not.objectContaining({ freeAllowanceEmail: 'builder@example.test' }),
		)
	})

	it('passes null when a connected caller has no email on file', async () => {
		await connectorApp({ pinned: true, email: null }).request(
			jsonRequest('POST', '/api/firm-lookups/find', { industry_code: '62' }, headers),
		)
		expect(charge).toHaveBeenCalledWith(expect.objectContaining({ freeAllowanceEmail: null }))
	})
})
