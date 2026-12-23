import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const helper = new URL('../../../../docker/agent-base/github-credential-helper.sh', import.meta.url)
	.pathname
const agentRun = readFileSync(
	new URL('../../../../docker/agent-base/agent-run.sh', import.meta.url),
	'utf8',
)

// Runs the helper the way git does: `get` plus key=value lines on stdin, and
// only the environment a session would carry.
function runHelper(stdin: string, env: Record<string, string> = {}) {
	const res = spawnSync('sh', [helper, 'get'], {
		input: stdin,
		encoding: 'utf8',
		env: { PATH: process.env.PATH ?? '', ...env },
	})
	return { stdout: res.stdout, stderr: res.stderr, status: res.status }
}

const input = (path?: string) =>
	`protocol=https\nhost=github.com\n${path ? `path=${path}\n` : ''}\n`

describe('github-credential-helper.sh', () => {
	it('uses the token for the owner of the repo being pushed to', () => {
		const res = runHelper(input('vaerksted-ai/maskin.io.git'), {
			GITHUB_TOKEN: 'tok-sindre',
			GITHUB_TOKEN_SINDRE_AI: 'tok-sindre',
			GITHUB_TOKEN_VAERKSTED_AI: 'tok-vaerksted',
		})
		expect(res.stdout).toBe('username=x-access-token\npassword=tok-vaerksted\n')
	})

	it('matches the owner case-insensitively', () => {
		const res = runHelper(input('Vaerksted-AI/maskin.io'), {
			GITHUB_TOKEN: 'tok-sindre',
			GITHUB_TOKEN_VAERKSTED_AI: 'tok-vaerksted',
		})
		expect(res.stdout).toContain('password=tok-vaerksted')
	})

	it('falls back to GITHUB_TOKEN for an owner with no per-owner token', () => {
		const res = runHelper(input('other-org/thing.git'), {
			GITHUB_TOKEN: 'tok-first',
			GITHUB_TOKEN_SINDRE_AI: 'tok-sindre',
		})
		expect(res.stdout).toContain('password=tok-first')
	})

	it('falls back to GITHUB_TOKEN when git sends no path', () => {
		const res = runHelper(input(), { GITHUB_TOKEN: 'tok-first' })
		expect(res.stdout).toContain('password=tok-first')
	})

	it('ignores a malformed path and uses GITHUB_TOKEN', () => {
		for (const path of ['vaerksted-ai', 'vaerksted-ai/a/b', 'vaerksted-ai/a;b']) {
			const res = runHelper(input(path), {
				GITHUB_TOKEN: 'tok-first',
				GITHUB_TOKEN_VAERKSTED_AI: 'tok-vaerksted',
			})
			expect(res.stdout).toContain('password=tok-first')
		}
	})

	it('says so once on stderr and answers nothing when there is no token', () => {
		const res = runHelper(input('vaerksted-ai/maskin.io.git'))
		expect(res.stdout).toBe('')
		expect(res.status).toBe(0)
		expect(res.stderr).toContain('no token for vaerksted-ai/maskin.io')
	})

	it('answers nothing for store and erase', () => {
		const res = spawnSync('sh', [helper, 'store'], {
			input: input('vaerksted-ai/x.git'),
			encoding: 'utf8',
			env: { PATH: process.env.PATH ?? '', GITHUB_TOKEN: 'tok-first' },
		})
		expect(res.status).toBe(0)
		expect(res.stdout).toBe('')
		expect(res.stderr).toBe('')
	})
})

describe('agent-run.sh setup_github_credential_helper', () => {
	it('turns on useHttpPath so git sends the repo path to the helper', () => {
		const fn = agentRun.match(/^setup_github_credential_helper\(\) \{\n[\s\S]*?^\}$/m)?.[0] ?? ''
		expect(fn).toContain('useHttpPath true')
	})
})
