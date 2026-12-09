import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
	type LinkedInMockServer,
	startLinkedInMock,
} from '../../../../../lib/integrations/providers/linkedin-unipile/__mocks__/unipile-server'
import {
	CreateAuthLinkResponseSchema,
	createAuthLink,
} from '../../../../../lib/integrations/providers/linkedin-unipile/client'
import { LinkedInUnavailableError } from '../../../../../lib/integrations/providers/linkedin-unipile/errors'
import {
	createLinkedInHttpClient,
	normalizeProfileIdentifier,
} from '../../../../../lib/integrations/providers/linkedin-unipile/unipile-client'

const ORIGINAL_ENV: Record<string, string | undefined> = {}
const ENV_KEYS = ['UNIPILE_BASE_URL', 'UNIPILE_API_KEY'] as const

let mock: LinkedInMockServer

beforeAll(async () => {
	for (const key of ENV_KEYS) ORIGINAL_ENV[key] = process.env[key]
	mock = await startLinkedInMock()
})

afterAll(async () => {
	await mock.close()
	for (const key of ENV_KEYS) {
		if (ORIGINAL_ENV[key] === undefined) delete process.env[key]
		else process.env[key] = ORIGINAL_ENV[key]
	}
})

beforeEach(() => {
	mock.resetInbox()
	process.env.UNIPILE_BASE_URL = mock.baseUrl
	process.env.UNIPILE_API_KEY = 'test-api-key'
})

describe('createAuthLink', () => {
	it('POSTs the v2 hosted-auth link request with providers, expires_on, redirect_uri, state', async () => {
		const expiresOn = new Date(Date.now() + 10 * 60_000).toISOString()
		const res = await createAuthLink({
			providers: ['linkedin'],
			expires_on: expiresOn,
			redirect_uri: 'http://localhost:3000/api/integrations/linkedin-unipile/callback',
			state: 'integration-abc',
		})
		expect(res.link).toContain(mock.baseUrl)

		const recorded = mock.inbox().find((c) => c.path === '/v2/auth/link')
		expect(recorded).toBeDefined()
		expect(recorded?.method).toBe('POST')
		const body = recorded?.body as Record<string, unknown>
		expect(body.providers).toEqual(['linkedin'])
		expect(body.expires_on).toBe(expiresOn)
		expect(body.redirect_uri).toBe(
			'http://localhost:3000/api/integrations/linkedin-unipile/callback',
		)
		expect(body.state).toBe('integration-abc')
	})

	it('wraps a network failure as LinkedInUnavailableError', async () => {
		process.env.UNIPILE_BASE_URL = 'http://127.0.0.1:1' // guaranteed unreachable
		await expect(
			createAuthLink({
				providers: ['linkedin'],
				expires_on: new Date(Date.now() + 60_000).toISOString(),
				redirect_uri: 'http://localhost/cb',
				state: 'x',
			}),
		).rejects.toBeInstanceOf(LinkedInUnavailableError)
	})

	// The mock is the only payload the tests above exercise, so a schema that
	// agrees with the mock and disagrees with LinkedIn passes everything while
	// every real connect 500s. Pin the schema to a payload captured verbatim
	// from api.unipile.com so the two cannot drift together.
	it('accepts the literal v2 response shape returned by api.unipile.com', () => {
		const live = {
			object: 'HostedAuthLink',
			link: 'https://auth.unipile.com/?token=GqdGwgnw.BwWSmuBA4H7upviYaYs2uCiNvvVRW5eI3kN3h65en%2Fs%3D',
		}
		const parsed = CreateAuthLinkResponseSchema.safeParse(live)
		expect(parsed.success).toBe(true)
	})

	it('rejects the v1-style nested {data:{link}} shape', () => {
		const parsed = CreateAuthLinkResponseSchema.safeParse({
			data: { link: 'https://auth.unipile.com/?token=abc' },
		})
		expect(parsed.success).toBe(false)
	})

	it('rejects a response missing the top-level link', async () => {
		// Point at a server that returns 404 (mock's default) to exercise the
		// !res.ok path — the client wraps it in LinkedInUnavailableError.
		process.env.UNIPILE_BASE_URL = `${mock.baseUrl}/nonexistent`
		await expect(
			createAuthLink({
				providers: ['linkedin'],
				expires_on: new Date(Date.now() + 60_000).toISOString(),
				redirect_uri: 'http://localhost/cb',
				state: 'y',
			}),
		).rejects.toBeInstanceOf(LinkedInUnavailableError)
	})

	// P3-H · reconnect variant. Unipile v2 uses the same POST /v2/auth/link
	// endpoint discriminated by `account_id` (existing acc_… id) instead of
	// `providers`. This test pins the wire body — a regression that sends
	// `providers` alongside `account_id`, or omits `account_id`, would fail
	// against the real Unipile API with a 400 (schema is `anyOf`).
	it('reconnect: POSTs { account_id, expires_on, redirect_uri, state } with NO providers', async () => {
		const expiresOn = new Date(Date.now() + 10 * 60_000).toISOString()
		const res = await createAuthLink({
			account_id: 'acc_01m2abxfsymmetric',
			expires_on: expiresOn,
			redirect_uri: 'http://localhost:3000/api/integrations/linkedin-unipile/callback',
			state: 'integration-abc.nonce',
		})
		expect(res.link).toContain(mock.baseUrl)

		const recorded = mock.inbox().find((c) => c.path === '/v2/auth/link')
		expect(recorded).toBeDefined()
		expect(recorded?.method).toBe('POST')
		const body = recorded?.body as Record<string, unknown>
		expect(body.account_id).toBe('acc_01m2abxfsymmetric')
		expect(body.expires_on).toBe(expiresOn)
		expect(body.redirect_uri).toBe(
			'http://localhost:3000/api/integrations/linkedin-unipile/callback',
		)
		expect(body.state).toBe('integration-abc.nonce')
		// Load-bearing: the two branches must not co-occur. The mock rejects
		// a request that carries both, mirroring the live Unipile 400.
		expect(body.providers).toBeUndefined()
		expect('providers' in body).toBe(false)
	})
})

/**
 * Route-shape tests for the read surface.
 *
 * Every LinkedIn bug found in live testing so far has been a wrong PATH, not
 * wrong logic: `data.link` vs `link`, `/chats` (501) vs
 * `/inboxes/:id/chats`, and `/users/relations` — which answers 200 with one
 * unrelated profile because it collides with `/users/:identifier`. These
 * assert the exact path each method calls, against the mock's recorded inbox.
 */
describe('read-surface routes', () => {
	function client() {
		return createLinkedInHttpClient({ baseUrl: mock.baseUrl, apiKey: 'test-api-key' })
	}
	const account_id = 'acc_1'

	it('reads a thread from /chats/:chat_id/messages', async () => {
		const res = await client().listMessages({ account_id, chat_id: 'chat-1', limit: 5 })
		expect(res.status).toBe(200)
		const call = mock.inbox().at(-1)
		expect(call?.method).toBe('GET')
		expect(call?.path).toBe('/v2/acc_1/chats/chat-1/messages?limit=5')
	})

	it('looks up the chat with one person at /users/:user_id/chat', async () => {
		const res = await client().getUserChat({ account_id, user_id: 'ACoAAAxxxxxB' })
		expect(res.status).toBe(200)
		const call = mock.inbox().at(-1)
		expect(call?.method).toBe('GET')
		expect(call?.path).toBe('/v2/acc_1/users/ACoAAAxxxxxB/chat')
	})

	// The collision that makes the wrong path silently succeed on the live API.
	it('reads connections from /users/me/relations, NOT /users/relations', async () => {
		await client().listRelations({ account_id, limit: 2 })
		const path = mock.inbox().at(-1)?.path ?? ''
		expect(path).toBe('/v2/acc_1/users/me/relations?limit=2')
		expect(path).not.toBe('/v2/acc_1/users/relations?limit=2')
	})

	it('posts a LinkedIn search URL built from keywords', async () => {
		await client().searchPeople({ account_id, keywords: 'growth lead' })
		const call = mock.inbox().at(-1)
		expect(call?.method).toBe('POST')
		expect(call?.path).toBe('/v2/acc_1/linkedin/search')
		expect((call?.body as { url?: string })?.url).toBe(
			'https://www.linkedin.com/search/results/people/?keywords=growth%20lead',
		)
	})

	it('passes an explicit search url through untouched', async () => {
		const url = 'https://www.linkedin.com/search/results/people/?keywords=cto&geoUrn=1'
		await client().searchPeople({ account_id, url })
		expect((mock.inbox().at(-1)?.body as { url?: string })?.url).toBe(url)
	})

	it('fetches one profile from /users/:identifier', async () => {
		await client().getProfile({ account_id, identifier: 'janedoe' })
		expect(mock.inbox().at(-1)?.path).toBe('/v2/acc_1/users/janedoe')
	})

	// The sections param is opt-in: a plain call must carry no query string, so
	// the default request is byte-for-byte what it was before.
	it('sends no with_sections by default', async () => {
		await client().getProfile({ account_id, identifier: 'janedoe' })
		expect(mock.inbox().at(-1)?.path).not.toContain('with_sections')
	})

	it('sends with_sections as a repeated query param when asked', async () => {
		await client().getProfile({
			account_id,
			identifier: 'janedoe',
			with_sections: ['linkedin_experience'],
		})
		expect(mock.inbox().at(-1)?.path).toBe(
			'/v2/acc_1/users/janedoe?with_sections=linkedin_experience',
		)
	})

	// An identifier can contain characters that would otherwise change the
	// path shape.
	it('url-encodes the identifier', async () => {
		await client().getProfile({ account_id, identifier: 'a/b?c' })
		expect(mock.inbox().at(-1)?.path).toBe('/v2/acc_1/users/a%2Fb%3Fc')
	})

	// The round-trip fault: `search_people` surfaces `recipient_urn` in URN
	// form, and feeding that exact value back into `get_profile` is what
	// faulted with INVALID_INPUT. The URN must be reduced to the bare provider
	// id BEFORE it reaches the path — a URN-encoded path still faults upstream.
	it('reduces a fsd_profile URN to the bare provider id', async () => {
		await client().getProfile({
			account_id,
			identifier: 'urn:li:fsd_profile:ACoAAAASpq0BvL5By3vIRVdRhE9_yF6d2AhFfLs',
		})
		const path = mock.inbox().at(-1)?.path ?? ''
		expect(path).toBe('/v2/acc_1/users/ACoAAAASpq0BvL5By3vIRVdRhE9_yF6d2AhFfLs')
		expect(path).not.toContain('urn')
	})

	it('reduces a person URN to the bare provider id', async () => {
		await client().getProfile({ account_id, identifier: 'urn:li:person:ACoAAAGMeU8BW-R2' })
		expect(mock.inbox().at(-1)?.path).toBe('/v2/acc_1/users/ACoAAAGMeU8BW-R2')
	})

	// The whole call, not just the path: a normalized identifier must still get
	// a 2xx with a parseable profile back. Pins that the mock answers with the
	// v2 shape (network_distance nested under `specifics`), so the mock cannot
	// drift back into agreeing with a reader that only looks top-level.
	it('gets a 200 with a v2-shaped profile for a URN identifier', async () => {
		const res = await client().getProfile({
			account_id,
			identifier: 'urn:li:fsd_profile:ACoAAAASpq0BvL5By3vIRVdRhE9_yF6d2AhFfLs',
		})
		expect(res.status).toBe(200)
		const body = res.body as { specifics?: { network_distance?: string } }
		expect(body.specifics?.network_distance).toBe('SECOND_DEGREE')
	})
})

describe('normalizeProfileIdentifier', () => {
	it.each([
		[
			'urn:li:fsd_profile:ACoAAAASpq0BvL5By3vIRVdRhE9_yF6d2AhFfLs',
			'ACoAAAASpq0BvL5By3vIRVdRhE9_yF6d2AhFfLs',
		],
		['urn:li:person:ACoAAAGMeU8BW-R2', 'ACoAAAGMeU8BW-R2'],
		['urn:li:member:100000001', '100000001'],
		['  urn:li:person:ACoAAA  ', 'ACoAAA'],
		['URN:LI:PERSON:ACoAAA', 'ACoAAA'],
		['karsten-rendemann-4394ab', 'karsten-rendemann-4394ab'],
		['ACoAAAASpq0BvL5By3vIRVdRhE9_yF6d2AhFfLs', 'ACoAAAASpq0BvL5By3vIRVdRhE9_yF6d2AhFfLs'],
		['me', 'me'],
	])('normalizes %s to %s', (input, expected) => {
		expect(normalizeProfileIdentifier(input)).toBe(expected)
	})
})

/**
 * Same class of bug as the read surfaces above, on the write side: LinkedIn
 * does not implement the bare "Start a Chat" route (`/v2/:account/chats/send`)
 * and answers 501 "Use Start a Chat in the given inbox endpoint" there, so
 * every attempt to open a NEW thread failed while replies into existing
 * threads kept working.
 */
describe('write-surface routes', () => {
	function client() {
		return createLinkedInHttpClient({ baseUrl: mock.baseUrl, apiKey: 'test-api-key' })
	}
	const account_id = 'acc_1'

	it('starts a new chat via the inbox-scoped route, NOT the bare /chats/send', async () => {
		const res = await client().sendMessage({
			account_id,
			recipient_urn: 'user-9',
			body: 'hei',
		})
		expect(res.status).toBe(200)
		const call = mock.inbox().at(-1)
		expect(call?.method).toBe('POST')
		expect(call?.path).toBe('/v2/acc_1/inboxes/CLASSIC_PRIMARY/chats/send')
		expect(call?.path).not.toBe('/v2/acc_1/chats/send')
		expect(call?.body).toEqual({ users_ids: ['user-9'], text: 'hei' })
	})

	it('honours an explicit inbox_id', async () => {
		await client().sendMessage({
			account_id,
			recipient_urn: 'user-9',
			body: 'hei',
			inbox_id: 'CLASSIC_ARCHIVED',
		})
		expect(mock.inbox().at(-1)?.path).toBe('/v2/acc_1/inboxes/CLASSIC_ARCHIVED/chats/send')
	})

	it('replies into an existing thread on the chat-scoped route', async () => {
		await client().reply({ account_id, thread_id: 'chat-1', body: 'takk' })
		const call = mock.inbox().at(-1)
		expect(call?.path).toBe('/v2/acc_1/chats/chat-1/messages/send')
		expect(call?.body).toEqual({ text: 'takk' })
	})

	it('sends the attachments array with a reply, and leaves it out when empty', async () => {
		const attachment = { content: 'JVBERg==', content_type: 'application/pdf', filename: 'a.pdf' }
		await client().reply({
			account_id,
			thread_id: 'chat-1',
			body: 'takk',
			attachments: [attachment],
		})
		expect(mock.inbox().at(-1)?.body).toEqual({ text: 'takk', attachments: [attachment] })

		await client().reply({ account_id, thread_id: 'chat-1', body: 'takk', attachments: [] })
		expect(mock.inbox().at(-1)?.body).toEqual({ text: 'takk' })
	})
})
