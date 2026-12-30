import { describe, expect, it, vi } from 'vitest'
import {
	CACHE_MAX_ENTRIES,
	CACHE_TTL_MS,
	type GithubConnection,
	type LinkRef,
	type LookupOutcome,
	createGithubLinkLookup,
} from '../../../lib/github-link-lookup/service'

const WS_A = '11111111-1111-4111-8111-111111111111'
const WS_B = '22222222-2222-4222-8222-222222222222'
const PULL: LinkRef = { owner: 'acme', repo: 'widgets', kind: 'pull', number: 7 }
const ISSUE: LinkRef = { owner: 'acme', repo: 'widgets', kind: 'issue', number: 9 }

function pullPayload(overrides: Record<string, unknown> = {}) {
	return {
		title: 'Add the thing',
		state: 'open',
		draft: false,
		merged: false,
		user: { login: 'octocat', id: 1, email: 'x@example.com' },
		updated_at: '2026-12-01T10:00:00Z',
		head: { ref: 'feat/thing', sha: 'abc' },
		base: { ref: 'main', repo: { full_name: 'acme/widgets' } },
		body: 'a very long body that must never leave the server',
		labels: [{ name: 'bug' }],
		assignees: [{ login: 'someone' }],
		requested_reviewers: [{ login: 'reviewer' }],
		comments: 12,
		additions: 100,
		...overrides,
	}
}

function issuePayload(overrides: Record<string, unknown> = {}) {
	return {
		title: 'It broke',
		state: 'open',
		user: { login: 'octocat' },
		updated_at: '2026-12-01T10:00:00Z',
		repository_url: 'https://api.github.com/repos/acme/widgets',
		body: 'secret body',
		...overrides,
	}
}

function json(status: number, body: unknown) {
	return new Response(JSON.stringify(body), { status })
}

function setup(
	opts: {
		connections?: Record<string, GithubConnection[]>
		response?: () => Response | Promise<Response>
		mint?: () => Promise<string>
	} = {},
) {
	const connections = opts.connections ?? {
		[WS_A]: [{ id: 'conn-a', ownerLogin: 'Acme' }],
	}
	let clock = 1_000_000
	const records: { outcome: LookupOutcome; client: string; cached: boolean }[] = []
	const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
		opts.response ? opts.response() : json(200, pullPayload()),
	)
	const mintToken = vi.fn(opts.mint ?? (async () => 'inst-token'))
	const listConnections = vi.fn(async (_db: unknown, workspaceId: string) => {
		return connections[workspaceId] ?? []
	})
	const lookup = createGithubLinkLookup<unknown>({
		listConnections,
		mintToken,
		fetch: fetchMock,
		record: (entry) => records.push(entry),
		now: () => clock,
	})
	return {
		lookup,
		fetchMock,
		mintToken,
		listConnections,
		records,
		advance: (ms: number) => {
			clock += ms
		},
	}
}

describe('github link lookup', () => {
	it('answers ok for a pull request and sends only the whitelisted keys', async () => {
		const t = setup()
		const reply = await t.lookup.lookup({}, WS_A, PULL, 'web')
		expect(Object.keys(reply).sort()).toEqual(
			[
				'author',
				'baseBranch',
				'headBranch',
				'kind',
				'number',
				'ok',
				'repo',
				'state',
				'title',
				'updatedAt',
			].sort(),
		)
		expect(reply).toEqual({
			ok: true,
			kind: 'pull',
			repo: 'acme/widgets',
			number: 7,
			title: 'Add the thing',
			state: 'open',
			author: 'octocat',
			headBranch: 'feat/thing',
			baseBranch: 'main',
			updatedAt: '2026-12-01T10:00:00Z',
		})
		const serialised = JSON.stringify(reply)
		for (const leaked of ['body', 'bug', 'someone', 'reviewer', 'x@example.com', 'abc']) {
			expect(serialised).not.toContain(leaked)
		}
	})

	it('maps draft and merged, and answers issues without branches', async () => {
		const draft = setup({ response: () => json(200, pullPayload({ draft: true })) })
		expect(await draft.lookup.lookup({}, WS_A, PULL, 'web')).toMatchObject({ state: 'draft' })

		const merged = setup({
			response: () => json(200, pullPayload({ state: 'closed', merged: true })),
		})
		expect(await merged.lookup.lookup({}, WS_A, PULL, 'web')).toMatchObject({ state: 'merged' })

		const closed = setup({ response: () => json(200, pullPayload({ state: 'closed' })) })
		expect(await closed.lookup.lookup({}, WS_A, PULL, 'web')).toMatchObject({ state: 'closed' })

		const issue = setup({ response: () => json(200, issuePayload()) })
		const reply = await issue.lookup.lookup({}, WS_A, ISSUE, 'web')
		expect(reply).toEqual({
			ok: true,
			kind: 'issue',
			repo: 'acme/widgets',
			number: 9,
			title: 'It broke',
			state: 'open',
			author: 'octocat',
			updatedAt: '2026-12-01T10:00:00Z',
		})
	})

	it('reads the right GitHub address with the installation token', async () => {
		const t = setup()
		await t.lookup.lookup({}, WS_A, PULL, 'web')
		const [url, init] = t.fetchMock.mock.calls[0] as [string, RequestInit]
		expect(url).toBe('https://api.github.com/repos/acme/widgets/pulls/7')
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer inst-token')
		expect(t.mintToken).toHaveBeenCalledWith({}, 'conn-a')
	})

	it('makes no outbound call for an owner with no matching connection', async () => {
		const t = setup()
		const reply = await t.lookup.lookup({}, WS_A, { ...PULL, owner: 'someone-else' }, 'web')
		expect(reply).toEqual({ ok: false })
		expect(t.mintToken).not.toHaveBeenCalled()
		expect(t.fetchMock).not.toHaveBeenCalled()
		expect(t.records.at(-1)?.outcome).toBe('no_connection')
	})

	it('treats a row with no stored owner login as unavailable, with no token and no read', async () => {
		const t = setup({ connections: { [WS_A]: [{ id: 'conn-old', ownerLogin: null }] } })
		const reply = await t.lookup.lookup({}, WS_A, PULL, 'web')
		expect(reply).toEqual({ ok: false })
		expect(t.mintToken).not.toHaveBeenCalled()
		expect(t.fetchMock).not.toHaveBeenCalled()
		expect(t.records.at(-1)?.outcome).toBe('no_connection')
	})

	it('answers for workspace A and unavailable for workspace B that has no GitHub row', async () => {
		const t = setup()
		expect(await t.lookup.lookup({}, WS_A, PULL, 'web')).toMatchObject({ ok: true })
		expect(await t.lookup.lookup({}, WS_B, PULL, 'web')).toEqual({ ok: false })
		// B's lookup read only B's rows, and made no second GitHub call.
		expect(t.listConnections).toHaveBeenLastCalledWith({}, WS_B)
		expect(t.fetchMock).toHaveBeenCalledTimes(1)
	})

	it('never serves one workspace from another workspace cache', async () => {
		const t = setup({
			connections: {
				[WS_A]: [{ id: 'conn-a', ownerLogin: 'acme' }],
				[WS_B]: [{ id: 'conn-b', ownerLogin: 'acme' }],
			},
		})
		await t.lookup.lookup({}, WS_A, PULL, 'web')
		await t.lookup.lookup({}, WS_B, PULL, 'web')
		expect(t.fetchMock).toHaveBeenCalledTimes(2)
		expect(t.mintToken).toHaveBeenNthCalledWith(1, {}, 'conn-a')
		expect(t.mintToken).toHaveBeenNthCalledWith(2, {}, 'conn-b')
	})

	it('caches for 60 seconds, unavailable results included', async () => {
		const t = setup()
		await t.lookup.lookup({}, WS_A, PULL, 'web')
		await t.lookup.lookup({}, WS_A, PULL, 'ios')
		expect(t.fetchMock).toHaveBeenCalledTimes(1)
		expect(t.records.map((r) => r.cached)).toEqual([false, true])

		const missing = { ...PULL, owner: 'nobody' }
		await t.lookup.lookup({}, WS_A, missing, 'web')
		await t.lookup.lookup({}, WS_A, missing, 'web')
		expect(t.listConnections).toHaveBeenCalledTimes(2)

		t.advance(CACHE_TTL_MS + 1)
		await t.lookup.lookup({}, WS_A, PULL, 'web')
		expect(t.fetchMock).toHaveBeenCalledTimes(2)
	})

	it('keeps at most 500 cache entries and drops the oldest first', async () => {
		const t = setup({
			connections: { [WS_A]: [{ id: 'conn-a', ownerLogin: 'acme' }] },
		})
		// All unavailable (no connection for this owner) so the limiter is never spent.
		for (let n = 1; n <= CACHE_MAX_ENTRIES + 5; n++) {
			await t.lookup.lookup({}, WS_A, { ...PULL, owner: 'nobody', number: n }, 'web')
		}
		expect(t.lookup._cacheSize()).toBe(CACHE_MAX_ENTRIES)
		const before = t.listConnections.mock.calls.length
		await t.lookup.lookup({}, WS_A, { ...PULL, owner: 'nobody', number: 1 }, 'web') // dropped
		expect(t.listConnections.mock.calls.length).toBe(before + 1)
		await t.lookup.lookup({}, WS_A, { ...PULL, owner: 'nobody', number: 500 }, 'web') // kept
		expect(t.listConnections.mock.calls.length).toBe(before + 1)
	})

	it('stops reading GitHub after the per-workspace limit and calls nothing over it', async () => {
		const t = setup()
		let ok = 0
		let limited = 0
		for (let n = 1; n <= 40; n++) {
			const reply = await t.lookup.lookup({}, WS_A, { ...PULL, number: n }, 'web')
			if (reply.ok) ok++
			else limited++
		}
		expect(ok).toBe(15)
		expect(limited).toBe(25)
		expect(t.fetchMock).toHaveBeenCalledTimes(15)
		expect(t.records.at(-1)?.outcome).toBe('limiter')
		// Another workspace has its own budget.
		const other = setup({ connections: { [WS_B]: [{ id: 'b', ownerLogin: 'acme' }] } })
		expect(await other.lookup.lookup({}, WS_B, PULL, 'web')).toMatchObject({ ok: true })
	})

	it('does not cache a limiter answer, so it clears as the bucket refills', async () => {
		const t = setup()
		for (let n = 1; n <= 16; n++) await t.lookup.lookup({}, WS_A, { ...PULL, number: n }, 'web')
		expect(t.records.at(-1)?.outcome).toBe('limiter')
		t.advance(5_000)
		expect(await t.lookup.lookup({}, WS_A, { ...PULL, number: 16 }, 'web')).toMatchObject({
			ok: true,
		})
	})

	it('is unavailable and counted when the token cannot be minted', async () => {
		const t = setup({
			mint: async () => {
				throw new Error('Failed to get installation access token: 401')
			},
		})
		expect(await t.lookup.lookup({}, WS_A, PULL, 'web')).toEqual({ ok: false })
		expect(t.fetchMock).not.toHaveBeenCalled()
		expect(t.records.at(-1)?.outcome).toBe('upstream_error')
	})

	it.each([
		[404, 'not_found'],
		[403, 'rate_limited'],
		[429, 'rate_limited'],
		[500, 'upstream_error'],
		[503, 'upstream_error'],
	] as const)('GitHub %i is unavailable and counted as %s', async (status, outcome) => {
		const t = setup({ response: () => json(status, { message: 'nope' }) })
		expect(await t.lookup.lookup({}, WS_A, PULL, 'web')).toEqual({ ok: false })
		expect(t.records.at(-1)?.outcome).toBe(outcome)
	})

	it('is unavailable when the read throws or the body is not usable', async () => {
		const thrown = setup({
			response: () => {
				throw new Error('network down')
			},
		})
		expect(await thrown.lookup.lookup({}, WS_A, PULL, 'web')).toEqual({ ok: false })
		const bad = setup({ response: () => new Response('<html>', { status: 200 }) })
		expect(await bad.lookup.lookup({}, WS_A, PULL, 'web')).toEqual({ ok: false })
		const partial = setup({ response: () => json(200, { title: 'x' }) })
		expect(await partial.lookup.lookup({}, WS_A, PULL, 'web')).toEqual({ ok: false })
	})

	it('is unavailable when the response comes from another owner (rename or transfer)', async () => {
		const t = setup({
			response: () =>
				json(200, pullPayload({ base: { ref: 'main', repo: { full_name: 'evil/widgets' } } })),
		})
		expect(await t.lookup.lookup({}, WS_A, PULL, 'web')).toEqual({ ok: false })
		expect(t.records.at(-1)?.outcome).toBe('owner_mismatch')
		const issue = setup({
			response: () =>
				json(200, issuePayload({ repository_url: 'https://api.github.com/repos/evil/widgets' })),
		})
		expect(await issue.lookup.lookup({}, WS_A, ISSUE, 'web')).toEqual({ ok: false })
	})

	it('is unavailable for an issues address that is really a pull request', async () => {
		const t = setup({
			response: () => json(200, issuePayload({ pull_request: { url: 'https://example.test' } })),
		})
		expect(await t.lookup.lookup({}, WS_A, ISSUE, 'web')).toEqual({ ok: false })
		expect(t.records.at(-1)?.outcome).toBe('not_found')
	})

	it('records outcome class, client label and cached flag only', async () => {
		const t = setup()
		await t.lookup.lookup({}, WS_A, PULL, 'ios')
		expect(t.records).toEqual([{ outcome: 'ok', client: 'ios', cached: false }])
	})

	it('matches the owner without regard to case', async () => {
		const t = setup()
		expect(await t.lookup.lookup({}, WS_A, { ...PULL, owner: 'ACME' }, 'web')).toMatchObject({
			ok: true,
		})
	})
})
