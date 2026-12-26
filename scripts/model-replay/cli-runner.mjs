// Runs one prompt through the Claude CLI against any Anthropic-format model URL, the way a
// session does, and summarises the stream. With the loader switch on, the request goes through
// the same proxy and load_tool server a device session uses (docker/agent-base), so MCP tools
// reach the model by name only.
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const AGENT_BASE = fileURLToPath(new URL('../../docker/agent-base/', import.meta.url))
// --base-url claude: use the Claude CLI's own login and address (the strong-model reference).
export const CLAUDE_LOGIN = 'claude'
export const HERE = fileURLToPath(new URL('./', import.meta.url))

// Starts the real proxy with the tool loader on, in front of the model URL. Returns the local
// URL the CLI should use and a stop function.
export async function startLoaderProxy(upstreamBaseUrl, workdir) {
	process.env.MASKIN_TOOL_CATALOG_FILE = join(workdir, 'tool-catalog.json')
	const { createProxyServer } = require(join(AGENT_BASE, 'strip-images-proxy.js'))
	const server = createProxyServer(
		upstreamBaseUrl,
		null,
		{ timeoutMs: 0, attemptsPerProvider: 0 },
		true,
	)
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	return {
		url: `http://127.0.0.1:${server.address().port}`,
		catalogFile: process.env.MASKIN_TOOL_CATALOG_FILE,
		stop: () => new Promise((resolve) => server.close(resolve)),
	}
}

export function loaderServerConfig(catalogFile) {
	return {
		command: 'node',
		args: [join(AGENT_BASE, 'tool-loader.js'), 'mcp'],
		env: { MASKIN_TOOL_CATALOG_FILE: catalogFile },
	}
}

// opts: { baseUrl, key, model, prompt, mcpServers, workdir, timeoutMs, effort, thinking, name }
export function runClaude(opts) {
	const dir = join(opts.workdir, `run-${opts.name}`)
	mkdirSync(dir, { recursive: true })
	const mcpConfig = join(dir, 'mcp.json')
	writeFileSync(mcpConfig, JSON.stringify({ mcpServers: opts.mcpServers }))
	const env = {
		...process.env,
		// Claude's own login lives in its normal config folder; any other model gets a clean one.
		...(opts.baseUrl === CLAUDE_LOGIN
			? {}
			: { CLAUDE_CONFIG_DIR: join(opts.workdir, 'claude-config') }),
		...(opts.baseUrl === CLAUDE_LOGIN
			? {}
			: {
					ANTHROPIC_BASE_URL: opts.baseUrl,
					ANTHROPIC_AUTH_TOKEN: opts.key,
					ANTHROPIC_API_KEY: '',
				}),
		ANTHROPIC_MODEL: opts.model,
		ANTHROPIC_SMALL_FAST_MODEL: opts.model,
		ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
		...(opts.thinking ? {} : { MAX_THINKING_TOKENS: '0' }),
	}
	const argv = [
		'-p',
		opts.prompt,
		'--output-format',
		'stream-json',
		'--verbose',
		'--model',
		opts.model,
		'--effort',
		opts.effort ?? 'low',
		'--mcp-config',
		mcpConfig,
		'--strict-mcp-config',
		'--dangerously-skip-permissions',
		'--tools',
		'',
		'--no-session-persistence',
	]
	return new Promise((resolve) => {
		const started = Date.now()
		const child = spawn(opts.claudeBin ?? 'claude', argv, { env, cwd: dir })
		let out = ''
		let err = ''
		let timedOut = false
		const timer = setTimeout(() => {
			timedOut = true
			child.kill('SIGKILL')
		}, opts.timeoutMs)
		child.stdout.on('data', (d) => {
			out += d
		})
		child.stderr.on('data', (d) => {
			err += d
		})
		child.on('error', (e) => {
			clearTimeout(timer)
			resolve({
				code: -1,
				timedOut,
				events: [],
				stderr: String(e.message),
				ms: Date.now() - started,
			})
		})
		child.on('close', (code) => {
			clearTimeout(timer)
			resolve({
				code,
				timedOut,
				events: parseStream(out),
				stderr: err.slice(-500),
				ms: Date.now() - started,
			})
		})
	})
}

function parseStream(out) {
	const events = []
	for (const line of out.split('\n')) {
		if (!line.startsWith('{')) continue
		try {
			events.push(JSON.parse(line))
		} catch {}
	}
	return events
}

// What the checks need from one CLI run. Tool names are stripped of their mcp__server__ prefix
// in `calls[].tool`; the full name stays in `calls[].full`.
export function summarise(run) {
	const calls = []
	const results = []
	const texts = []
	let result = null
	let turns = 0
	for (const e of run.events) {
		if (e.type === 'assistant') {
			turns++
			for (const b of e.message?.content ?? []) {
				if (b.type === 'tool_use') {
					calls.push({
						id: b.id,
						full: b.name,
						tool: b.name.replace(/^mcp__.+?__/, ''),
						input: b.input,
					})
				}
				if (b.type === 'text') texts.push(b.text)
			}
		} else if (e.type === 'user') {
			for (const b of e.message?.content ?? []) {
				if (b.type === 'tool_result')
					results.push({ id: b.tool_use_id, error: b.is_error === true })
			}
		} else if (e.type === 'result') {
			result = e
		}
	}
	return {
		calls,
		results,
		texts,
		turns,
		finalText: result?.result ?? texts.at(-1) ?? '',
		usage: result?.usage ?? {},
		cliError: result?.is_error === true || run.code !== 0 || run.timedOut,
		timedOut: run.timedOut,
		stderr: run.stderr,
		ms: run.ms,
	}
}
