import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const script = readFileSync(
	new URL('../../../../docker/agent-base/agent-run.sh', import.meta.url),
	'utf8',
)
const fn = script.match(/^wait_for_maskin_api\(\) \{\n[\s\S]*?^\}$/m)?.[0] ?? ''

let dir: string
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'wait-for-api-'))
	// sleep is a no-op so the poll loop runs instantly; date is real.
	writeFileSync(join(dir, 'sleep'), '#!/bin/bash\nexit 0\n')
	chmodSync(join(dir, 'sleep'), 0o755)
})
afterEach(() => {
	rmSync(dir, { recursive: true, force: true })
})

/**
 * Runs the container's real wait_for_maskin_api with a stand-in curl that fails
 * `failures` times (the API restarting) and then answers, and returns how many
 * times the API was probed.
 */
function run(failures: number, env: Record<string, string> = {}) {
	writeFileSync(
		join(dir, 'curl'),
		`#!/bin/bash
n=$(cat "${dir}/calls" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "${dir}/calls"
echo "$@" >> "${dir}/args"
[ "$n" -gt ${failures} ]
`,
	)
	chmodSync(join(dir, 'curl'), 0o755)
	const res = spawnSync('bash', ['-c', `set -eo pipefail\n${fn}\nwait_for_maskin_api`], {
		env: {
			PATH: `${dir}:${process.env.PATH ?? ''}`,
			MCP_CONFIG_FILE: '/tmp/mcp-config.json',
			MASKIN_API_URL: 'http://fake-api:3000',
			...env,
		},
		encoding: 'utf8',
	})
	let calls = 0
	try {
		calls = Number(readFileSync(join(dir, 'calls'), 'utf8'))
	} catch {
		// never probed
	}
	return { res, calls }
}

describe('wait_for_maskin_api', () => {
	it('extracts the function from agent-run.sh', () => {
		expect(fn).toContain('wait_for_maskin_api()')
	})

	it('probes once and starts straight away when the API is up', () => {
		const { res, calls } = run(0)
		expect(res.status, res.stderr).toBe(0)
		expect(calls).toBe(1)
		expect(res.stdout).not.toContain('answered after')
		expect(readFileSync(join(dir, 'args'), 'utf8')).toContain('http://fake-api:3000/api/health')
	})

	it('keeps probing while the API is restarting, then starts once it answers', () => {
		const { res, calls } = run(3)
		expect(res.status, res.stderr).toBe(0)
		expect(calls).toBe(4)
		expect(res.stderr).not.toContain('WARNING')
	})

	it('starts anyway with a warning when the API never answers within the budget', () => {
		const { res, calls } = run(1_000_000, { MASKIN_API_WAIT_SECS: '1' })
		expect(res.status, res.stderr).toBe(0)
		expect(calls).toBeGreaterThan(0)
		expect(res.stderr).toContain('did not answer within 1s')
	})

	it('does not probe when no tool servers are configured', () => {
		const { res, calls } = run(0, { MCP_CONFIG_FILE: '' })
		expect(res.status, res.stderr).toBe(0)
		expect(calls).toBe(0)
	})

	it('does not probe when MASKIN_API_WAIT_SECS is 0', () => {
		const { res, calls } = run(0, { MASKIN_API_WAIT_SECS: '0' })
		expect(res.status, res.stderr).toBe(0)
		expect(calls).toBe(0)
	})

	it('falls back to the default budget for a non-numeric MASKIN_API_WAIT_SECS', () => {
		const { res, calls } = run(0, { MASKIN_API_WAIT_SECS: 'soon' })
		expect(res.status, res.stderr).toBe(0)
		expect(calls).toBe(1)
	})
})
