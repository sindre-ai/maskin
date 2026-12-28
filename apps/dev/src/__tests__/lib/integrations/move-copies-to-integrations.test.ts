import { describe, expect, it } from 'vitest'
import {
	type CopyCandidate,
	credentialSecrets,
	entrySecrets,
	matchCopy,
} from '../../../lib/integrations/move-copies-to-integrations'

const SECRET = 'xoxb-fake-bot-token-0123456789'

function candidate(overrides: Partial<CopyCandidate> & Pick<CopyCandidate, 'id' | 'provider'>) {
	return {
		displayName: null,
		config: null,
		unipileAccSlug: null,
		secrets: [],
		exposed: true,
		...overrides,
	} satisfies CopyCandidate
}

const github = (id: string, owner: string) =>
	candidate({ id, provider: 'github', config: { owner_login: owner } })
const githubCopy = (token: string) => ({
	type: 'stdio',
	command: 'github-mcp-server',
	args: ['stdio'],
	env: { GITHUB_PERSONAL_ACCESS_TOKEN: token },
})

describe('matchCopy', () => {
	it('moves a copy that points at the installation variable of one integration', () => {
		const verdict = matchCopy(githubCopy('${GITHUB_TOKEN_ACME}'), [
			github('a', 'acme'),
			github('b', 'beta'),
		])
		expect(verdict).toEqual({ moves: true, integrationId: 'a', how: 'reference' })
	})

	it('moves the bare GITHUB_TOKEN copy to the oldest installation', () => {
		const verdict = matchCopy(githubCopy('${GITHUB_TOKEN}'), [
			github('a', 'acme'),
			github('b', 'beta'),
		])
		expect(verdict).toEqual({ moves: true, integrationId: 'a', how: 'reference' })
	})

	it('moves a copy that carries the same secret the integration stores', () => {
		const slackLike = candidate({ id: 's', provider: 'posthog', secrets: [SECRET] })
		const copy = {
			type: 'http',
			url: 'https://mcp.posthog.com/mcp',
			headers: { Authorization: `Bearer ${SECRET}` },
		}
		expect(matchCopy(copy, [slackLike])).toEqual({
			moves: true,
			integrationId: 's',
			how: 'same_secret',
		})
	})

	it('keeps a copy whose credential differs from every integration', () => {
		const verdict = matchCopy(githubCopy('ghp_personal_token_value_123'), [github('a', 'acme')])
		expect(verdict.moves).toBe(false)
	})

	it('keeps a copy when two integrations could be the match', () => {
		const one = candidate({ id: 'a', provider: 'posthog', secrets: [SECRET] })
		const two = candidate({ id: 'b', provider: 'posthog', secrets: [SECRET] })
		const copy = {
			type: 'http',
			url: 'https://mcp.posthog.com/mcp',
			headers: { Authorization: `Bearer ${SECRET}` },
		}
		expect(matchCopy(copy, [one, two]).moves).toBe(false)
	})
})

describe('secrets', () => {
	it('reads only secret-looking credential fields', () => {
		expect(
			credentialSecrets({
				accessToken: SECRET,
				installationId: '4242',
				url: 'https://x.example.com',
			}),
		).toEqual([SECRET])
	})

	it('reads env, header and arg values and ignores placeholders and short values', () => {
		const found = entrySecrets({
			env: { A: SECRET, B: '${GITHUB_TOKEN}', C: 'short' },
			headers: { Authorization: 'Bearer header-secret-0123456789' },
			args: ['--api-key', 'arg-secret-0123456789'],
		})
		expect(found.sort()).toEqual(
			['arg-secret-0123456789', 'header-secret-0123456789', SECRET].sort(),
		)
	})
})
