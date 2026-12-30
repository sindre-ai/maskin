import { describe, expect, it, vi } from 'vitest'
import { createGithubLinkLookup } from '../../lib/github-link-lookup/service'
import { createGithubLinkLookupRoutes } from '../../routes/github-link-lookup'
import { jsonGet } from '../helpers'
import { createTestApp } from '../setup'

const WS = '11111111-1111-4111-8111-111111111111'
const headers = { 'x-workspace-id': WS }
const QUERY = 'owner=acme&repo=widgets&kind=pull&number=7'
const MEMBER = [{ actorId: 'test-actor-id' }]

function build() {
	const fetchMock = vi.fn(
		async (_url: string, _init: RequestInit) =>
			new Response(
				JSON.stringify({
					title: 'Add the thing',
					state: 'open',
					user: { login: 'octocat' },
					updated_at: '2026-12-01T10:00:00Z',
					head: { ref: 'feat/thing' },
					base: { ref: 'main', repo: { full_name: 'acme/widgets' } },
					body: 'never leaves',
				}),
				{ status: 200 },
			),
	)
	const lookup = createGithubLinkLookup<never>({
		listConnections: async () => [{ id: 'conn', ownerLogin: 'acme' }],
		mintToken: async () => 'token',
		fetch: fetchMock,
		record: () => {},
	})
	const test = createTestApp(
		createGithubLinkLookupRoutes(lookup as never) as never,
		'/api/github-link-lookup',
	)
	return { ...test, fetchMock }
}

describe('GET /api/github-link-lookup', () => {
	it('answers ok for a member, with the whitelisted keys only', async () => {
		const { app, mockResults } = build()
		mockResults.selectQueue = [MEMBER]
		const res = await app.request(jsonGet(`/api/github-link-lookup?${QUERY}&client=ios`, headers))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({ ok: true, repo: 'acme/widgets', state: 'open', author: 'octocat' })
		expect(JSON.stringify(body)).not.toContain('never leaves')
	})

	it('gives a non-member 403, even for a link that is already cached', async () => {
		const { app, mockResults, fetchMock } = build()
		mockResults.selectQueue = [MEMBER]
		expect((await app.request(jsonGet(`/api/github-link-lookup?${QUERY}`, headers))).status).toBe(
			200,
		)
		expect(fetchMock).toHaveBeenCalledTimes(1)

		mockResults.selectQueue = [[]] // isWorkspaceMember: no row
		const res = await app.request(jsonGet(`/api/github-link-lookup?${QUERY}`, headers))
		expect(res.status).toBe(403)
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it.each([
		['a bad slug', 'owner=ac%20me&repo=widgets&kind=pull&number=7'],
		['a path injection in the repo', 'owner=acme&repo=..&kind=pull&number=7'],
		['a path injection with slashes', 'owner=acme&repo=widgets%2F..%2Fuser&kind=pull&number=7'],
		['a query injection', 'owner=acme%3Fx%3D1&repo=widgets&kind=pull&number=7'],
		['an unknown kind', 'owner=acme&repo=widgets&kind=commit&number=7'],
		['a non-integer number', 'owner=acme&repo=widgets&kind=pull&number=7.5'],
		['zero', 'owner=acme&repo=widgets&kind=pull&number=0'],
		['a negative number', 'owner=acme&repo=widgets&kind=pull&number=-3'],
		['a ten digit number', 'owner=acme&repo=widgets&kind=pull&number=1234567890'],
		['a missing owner', 'repo=widgets&kind=pull&number=7'],
	])('returns 400 and makes no outbound call for %s', async (_label, query) => {
		const { app, mockResults, fetchMock } = build()
		mockResults.selectQueue = [MEMBER]
		const res = await app.request(jsonGet(`/api/github-link-lookup?${query}`, headers))
		expect(res.status).toBe(400)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('counts an unknown client label as web instead of refusing it', async () => {
		const { app, mockResults } = build()
		mockResults.selectQueue = [MEMBER]
		const res = await app.request(
			jsonGet(`/api/github-link-lookup?${QUERY}&client=android`, headers),
		)
		expect(res.status).toBe(200)
	})
})
