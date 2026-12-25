import { describe, expect, it, vi } from 'vitest'
import {
	META_GRAPH_VERSION,
	appSecretProof,
	classifyMetaError,
	graphRequest,
	inspectToken,
} from '../../../../../lib/integrations/providers/meta/graph'

const err = (code: number, subcode?: number, message = 'x') => ({
	error: { code, error_subcode: subcode, message },
})

describe('classifyMetaError', () => {
	it('names the kind and always carries Meta code', () => {
		expect(classifyMetaError(400, err(190)).kind).toBe('token_invalid')
		expect(classifyMetaError(400, err(4)).kind).toBe('rate_limit')
		expect(classifyMetaError(429, null).kind).toBe('rate_limit')
		expect(classifyMetaError(400, err(10, 2018278)).kind).toBe('window_closed')
		expect(classifyMetaError(400, err(131047)).kind).toBe('window_closed')
		expect(classifyMetaError(403, err(200)).kind).toBe('permission')
		expect(classifyMetaError(500, null).kind).toBe('unavailable')
		expect(classifyMetaError(400, err(100, undefined, 'Invalid parameter')).kind).toBe(
			'invalid_request',
		)
		const withSub = classifyMetaError(400, err(10, 2018278))
		expect(withSub.code).toBe('10')
		expect(withSub.subcode).toBe('2018278')
		expect(withSub.message).toContain('Meta error 10, subcode 2018278')
	})
	it('says do not retry for a dead token and puts a refusal reason in an invalid request', () => {
		expect(classifyMetaError(400, err(190)).message).toContain('Do not retry')
		expect(classifyMetaError(400, err(100, undefined, 'Invalid   parameter')).message).toContain(
			'Invalid parameter',
		)
	})
})

describe('graphRequest', () => {
	it('calls the pinned version with a bearer token and appsecret_proof', async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: '1' }), { status: 200 }))
		const res = await graphRequest({
			token: 'TOK',
			appSecret: 'SEC',
			path: '/me/accounts',
			query: { fields: 'id', skip: undefined },
			fetchImpl: fetchImpl as unknown as typeof fetch,
		})
		expect(res).toEqual({ ok: true, data: { id: '1' } })
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit]
		expect(url.pathname).toBe(`/${META_GRAPH_VERSION}/me/accounts`)
		expect(url.searchParams.get('fields')).toBe('id')
		expect(url.searchParams.has('skip')).toBe(false)
		expect(url.searchParams.get('appsecret_proof')).toBe(appSecretProof('TOK', 'SEC'))
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer TOK')
	})
	it('turns a Meta error into a result and a network failure into unavailable', async () => {
		const bad = vi.fn(async () => new Response(JSON.stringify(err(190)), { status: 400 }))
		const a = await graphRequest({
			token: 't',
			path: 'me',
			fetchImpl: bad as unknown as typeof fetch,
		})
		expect(a.ok === false && a.error.kind).toBe('token_invalid')
		const down = vi.fn(async () => {
			throw new Error('boom')
		})
		const b = await graphRequest({
			token: 't',
			path: 'me',
			fetchImpl: down as unknown as typeof fetch,
		})
		expect(b.ok === false && b.error.kind).toBe('unavailable')
	})
})

describe('inspectToken', () => {
	const run = async (data: Record<string, unknown>) =>
		inspectToken({
			appId: '111',
			appSecret: 'sec',
			token: 'T',
			fetchImpl: vi.fn(
				async () => new Response(JSON.stringify({ data }), { status: 200 }),
			) as unknown as typeof fetch,
		})
	it('reads expiry in milliseconds and treats expires_at 0 as never', async () => {
		const lapsing = await run({
			is_valid: true,
			app_id: '111',
			expires_at: 1_800_000_000,
			scopes: ['a'],
		})
		expect(lapsing).toMatchObject({
			ok: true,
			data: { valid: true, appId: '111', expiresAt: 1_800_000_000_000, scopes: ['a'] },
		})
		const never = await run({ is_valid: true, app_id: '111', expires_at: 0 })
		expect(never).toMatchObject({ ok: true, data: { expiresAt: null } })
		const invalid = await run({ is_valid: false })
		expect(invalid).toMatchObject({ ok: true, data: { valid: false } })
	})
})
