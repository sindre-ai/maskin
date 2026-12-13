import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const helper = new URL('../../../../docker/agent-base/github-credential-helper.sh', import.meta.url)
	.pathname
const agentRun = readFileSync(
	new URL('../../../../docker/agent-base/agent-run.sh', import.meta.url),
	'utf8',
)

const IDS = JSON.stringify({ 'sindre-ai': 'id-sindre', 'vaerksted-ai': 'id-vaerksted' })

// A fake curl that records the URL it was called with and answers with a token
// named after the integration id in that URL.
function runHelper(stdin: string, env: Record<string, string> = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'cred-helper-'))
	const log = join(dir, 'curl.log')
	const curl = join(dir, 'curl')
	writeFileSync(
		curl,
		`#!/bin/sh
for a; do last="$a"; done
echo "$last" >> "$CURL_LOG"
printf '{"token":"tok-for-%s"}' "$(echo "$last" | sed 's|.*integrations/\\([^/]*\\)/.*|\\1|')"
`,
	)
	chmodSync(curl, 0o755)
	const res = spawnSync('sh', [helper, 'get'], {
		input: stdin,
		encoding: 'utf8',
		env: {
			PATH: `${dir}:${process.env.PATH ?? ''}`,
			CURL_LOG: log,
			MASKIN_API_KEY: 'k',
			MASKIN_WORKSPACE_ID: 'w',
			MASKIN_API_URL: 'http://api',
			GITHUB_INTEGRATION_ID: 'id-sindre',
			GITHUB_INTEGRATION_IDS: IDS,
			GITHUB_REPO: 'sindre-ai/maskin',
			...env,
		},
	})
	let url = ''
	try {
		url = readFileSync(log, 'utf8').trim()
	} catch {
		// curl never ran
	}
	return { stdout: res.stdout, url }
}

const input = (path?: string) =>
	`protocol=https\nhost=github.com\n${path ? `path=${path}\n` : ''}\n`

describe('github-credential-helper.sh', () => {
	it('uses the install that owns the repo being pushed to', () => {
		const res = runHelper(input('vaerksted-ai/maskin.io.git'))
		expect(res.stdout).toContain('password=tok-for-id-vaerksted')
		expect(res.url).toBe(
			'http://api/api/integrations/id-vaerksted/github-token?repo=vaerksted-ai%2Fmaskin.io',
		)
	})

	it('uses the first install for a repo owned by the first owner', () => {
		const res = runHelper(input('sindre-ai/maskin.git'))
		expect(res.stdout).toContain('password=tok-for-id-sindre')
		expect(res.url).toContain('/integrations/id-sindre/')
	})

	it('matches the owner case-insensitively', () => {
		const res = runHelper(input('Vaerksted-AI/maskin.io'))
		expect(res.stdout).toContain('password=tok-for-id-vaerksted')
	})

	it('falls back to the first install and GITHUB_REPO for an owner with no install', () => {
		const res = runHelper(input('other-org/thing.git'))
		expect(res.stdout).toContain('password=tok-for-id-sindre')
		expect(res.url).toBe(
			'http://api/api/integrations/id-sindre/github-token?repo=sindre-ai%2Fmaskin',
		)
	})

	it('falls back to the first install when git sends no path', () => {
		const res = runHelper(input())
		expect(res.stdout).toContain('password=tok-for-id-sindre')
		expect(res.url).toContain('/integrations/id-sindre/')
	})

	it('falls back when GITHUB_INTEGRATION_IDS is unset', () => {
		const res = runHelper(input('vaerksted-ai/maskin.io.git'), { GITHUB_INTEGRATION_IDS: '' })
		expect(res.stdout).toContain('password=tok-for-id-sindre')
	})

	it('ignores a malformed path or an id that is not a plain id', () => {
		for (const path of ['vaerksted-ai', 'vaerksted-ai/a/b', 'vaerksted-ai/a;b']) {
			expect(runHelper(input(path)).stdout).toContain('password=tok-for-id-sindre')
		}
		const bad = runHelper(input('vaerksted-ai/x.git'), {
			GITHUB_INTEGRATION_IDS: JSON.stringify({ 'vaerksted-ai': 'a/../b' }),
		})
		expect(bad.stdout).toContain('password=tok-for-id-sindre')
	})

	it('answers nothing for store and erase', () => {
		const res = spawnSync('sh', [helper, 'store'], {
			input: input('vaerksted-ai/x.git'),
			encoding: 'utf8',
			env: { PATH: process.env.PATH ?? '', GITHUB_INTEGRATION_ID: 'id-sindre' },
		})
		expect(res.status).toBe(0)
		expect(res.stdout).toBe('')
	})
})

describe('agent-run.sh setup_github_credential_helper', () => {
	it('turns on useHttpPath so git sends the repo path to the helper', () => {
		const fn = agentRun.match(/^setup_github_credential_helper\(\) \{\n[\s\S]*?^\}$/m)?.[0] ?? ''
		expect(fn).toContain('useHttpPath true')
	})
})
