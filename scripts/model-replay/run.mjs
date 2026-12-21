#!/usr/bin/env node
// One command that tests any model on any Anthropic-format URL: the tool checks, the tool-list
// probe and 30 replays of real jobs, judged against what the strong model did. Writes one result
// file. See README.md for the arguments, the pass bar and what each part means.
//
//   MODEL_API_KEY=... node scripts/model-replay/run.mjs --base-url http://localhost:11434 \
//     --model qwen3.6:35b-a3b [--loader] [--out result.json]
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { maskinClient, runToolChecks, runToolListProbe } from './checks.mjs'
import {
	CLAUDE_LOGIN,
	loaderServerConfig,
	runClaude,
	startLoaderProxy,
	summarise,
} from './cli-runner.mjs'
import { expandRuns, loadReplays, runReplay, summarise as summariseReplays } from './replays.mjs'

export const REPLAYS_EXPECTED = 30
export const REPLAY_BAR = 28

const OPTIONS = {
	'base-url': { type: 'string' },
	model: { type: 'string' },
	key: { type: 'string' },
	loader: { type: 'boolean', default: false },
	out: { type: 'string' },
	effort: { type: 'string', default: 'low' },
	thinking: { type: 'boolean', default: false },
	timeout: { type: 'string', default: '420' },
	'context-tokens': { type: 'string' },
	'actor-id': { type: 'string' },
	'object-type': { type: 'string', default: 'insight' },
	'object-status': { type: 'string', default: 'new' },
	'allow-writes': { type: 'boolean', default: false },
	only: { type: 'string', multiple: true },
	runs: { type: 'string' },
	'replays-only': { type: 'boolean', default: false },
	'claude-bin': { type: 'string' },
	help: { type: 'boolean', default: false },
}

const USAGE = `Usage: MODEL_API_KEY=... node scripts/model-replay/run.mjs --base-url <url> --model <name> [options]
  --base-url URL         Anthropic-format address of the model server (http://localhost:11434, ...)
  --model NAME           model name exactly as the server knows it
  --key KEY              or env MODEL_API_KEY; any non-empty text for a local server
                         (--base-url claude uses the Claude CLI's own login: the strong-model reference)
  --loader               also run through the on-demand tool loader (device sessions)
  --out FILE             result file (default ./replay-result-<model>-<time>.json)
  --context-tokens N     context you set on the server; recorded next to what the server reports
  --actor-id ID          agent with a description, for the actor round trip
  --allow-writes         run the two checks that write (actor round trip, nested write)
  --object-type/status   object the nested-write check creates (default insight / new)
  --only ID              run only these replays (the bar cannot pass on a partial run)
  --runs N               runs per replay instead of the recorded number (partial run)
  --replays-only         skip the probe and the tool checks (partial run, for reference runs)
  --effort, --thinking, --timeout, --claude-bin
Live checks read MASKIN_API_URL, MASKIN_API_KEY, MASKIN_WORKSPACE_ID: use a TEST workspace.`

function fail(msg) {
	console.error(msg)
	process.exit(2)
}

// What context the model server actually ran with, asked of the server itself. Each server
// reports it in its own place; null when none does.
export async function detectServer(baseUrl, model, key) {
	const origin = new URL(baseUrl).origin
	const headers = key ? { authorization: `Bearer ${key}` } : {}
	const get = async (url) => {
		try {
			const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) })
			return res.ok ? await res.json() : null
		} catch {
			return null
		}
	}
	const out = { contextTokens: null, contextSource: 'not reported by the server', version: null }
	const ps = await get(`${origin}/api/ps`)
	const loaded = ps?.models?.find((m) => m.name === model || m.model === model) ?? ps?.models?.[0]
	if (loaded?.context_length) {
		out.contextTokens = loaded.context_length
		out.contextSource = 'ollama /api/ps context_length'
		out.version = (await get(`${origin}/api/version`))?.version ?? null
		return out
	}
	const props = await get(`${origin}/props`)
	const nctx = props?.default_generation_settings?.n_ctx ?? props?.n_ctx
	if (nctx) {
		out.contextTokens = nctx
		out.contextSource = 'llama.cpp /props n_ctx'
		out.version = props?.build_info ?? null
		return out
	}
	const list = await get(`${origin}/v1/models`)
	const entry = list?.data?.find((m) => m.id === model)
	const len = entry?.max_model_len ?? entry?.context_length
	if (len) {
		out.contextTokens = len
		out.contextSource = '/v1/models context length'
	}
	return out
}

export async function main(argv = process.argv.slice(2), env = process.env) {
	const { values: a } = parseArgs({ args: argv, options: OPTIONS })
	if (a.help) return console.log(USAGE)
	const viaLogin = a['base-url'] === CLAUDE_LOGIN
	const key = a.key ?? env.MODEL_API_KEY ?? (viaLogin ? 'login' : undefined)
	if (!a['base-url'] || !a.model || !key) fail(`Need --base-url, --model and a key.\n${USAGE}`)
	const timeoutMs = Number(a.timeout) * 1000
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) fail('--timeout must be seconds above 0')

	const live =
		env.MASKIN_API_URL && env.MASKIN_API_KEY && env.MASKIN_WORKSPACE_ID
			? {
					apiUrl: env.MASKIN_API_URL,
					apiKey: env.MASKIN_API_KEY,
					workspaceId: env.MASKIN_WORKSPACE_ID,
				}
			: null
	if (live && a['allow-writes'] && !a['actor-id']) fail('--allow-writes needs --actor-id')

	const workdir = mkdtempSync(join(tmpdir(), 'model-replay-'))
	mkdirSync(join(workdir, 'claude-config'), { recursive: true })
	if (viaLogin && a.loader) fail('--loader needs a model URL, not --base-url claude')
	const proxy = a.loader ? await startLoaderProxy(a['base-url'], workdir) : null
	const loaderCfg = proxy ? loaderServerConfig(proxy.catalogFile) : null
	const baseUrl = proxy ? proxy.url : a['base-url']

	const ctx = {
		workdir,
		loaderCfg,
		live,
		actorId: a['actor-id'],
		objectType: a['object-type'],
		objectStatus: a['object-status'],
		allowWrites: a['allow-writes'],
		mcpCall: live ? maskinClient(live) : null,
		run: async (name, prompt, mcpServers) =>
			summarise(
				await runClaude({
					baseUrl,
					key,
					model: a.model,
					prompt,
					mcpServers,
					workdir,
					timeoutMs,
					effort: a.effort,
					thinking: a.thinking,
					name,
					claudeBin: a['claude-bin'],
				}),
			),
	}

	const startedAt = new Date().toISOString()
	const say = (m) => console.error(m)
	try {
		const partial = a['replays-only'] || a.runs !== undefined || Boolean(a.only?.length)
		const skipped = {
			pass: false,
			skipped: true,
			detail: 'skipped (--replays-only)',
			fakeToolCalls: 0,
		}
		say('tool-list probe...')
		const probe = a['replays-only'] ? skipped : await runToolListProbe(ctx)
		const server = viaLogin
			? {
					contextTokens: null,
					contextSource: 'Claude CLI login, not a model server',
					version: null,
				}
			: await detectServer(a['base-url'], a.model, key)
		say(`  ${probe.pass ? 'PASS' : probe.skipped ? 'SKIP' : 'FAIL'}  ${probe.detail}`)
		if (!probe.pass && !probe.skipped)
			say('  The probe failed, so the replay counts below are not trustworthy.')

		say('tool checks...')
		const checks = a['replays-only'] ? [] : await runToolChecks(ctx)
		for (const c of checks)
			say(`  ${c.pass ? 'PASS' : c.skipped ? 'SKIP' : 'FAIL'}  ${c.name}  ${c.detail}`)

		const wanted = a.only?.length ? new Set(a.only) : null
		const replays = loadReplays(env.MODEL_REPLAY_DIR || undefined).filter(
			(r) => !wanted || wanted.has(r.id),
		)
		const runs = expandRuns(a.runs ? replays.map((r) => ({ ...r, runs: Number(a.runs) })) : replays)
		say(`replays (${runs.length})...`)
		const rows = []
		for (const r of runs) {
			const row = await runReplay(ctx, r)
			rows.push(row)
			say(`  ${row.match ? 'MATCH' : 'MISS '}  ${row.id}#${row.run}  ${row.reasons.join(',')}`)
		}
		const summary = summariseReplays(rows)
		for (const e of summary.missesByInput) {
			say(
				`  input ${e.id}: ${e.missed} of ${e.runs} missed${e.referenceDisagrees ? ' (reference runs disagree)' : ''}`,
			)
		}

		const fakeAll =
			summary.fakeToolCalls + checks.reduce((n, c) => n + c.fakeToolCalls, 0) + probe.fakeToolCalls
		const bar = {
			replaysMatchedAtLeast: REPLAY_BAR,
			ofReplays: REPLAYS_EXPECTED,
			fullReplaySet: rows.length === REPLAYS_EXPECTED,
			replaysOk: summary.matched >= REPLAY_BAR,
			partialRun: partial,
			checksOk: !a['replays-only'] && checks.every((c) => c.pass),
			probeOk: probe.pass,
			fakeToolCallsOk: fakeAll === 0,
		}
		bar.passed =
			!partial &&
			bar.fullReplaySet &&
			bar.replaysOk &&
			bar.checksOk &&
			bar.probeOk &&
			bar.fakeToolCallsOk
		const result = {
			schema: 1,
			startedAt,
			finishedAt: new Date().toISOString(),
			model: a.model,
			baseUrl: a['base-url'],
			viaToolLoader: Boolean(a.loader),
			effort: a.effort,
			thinking: a.thinking,
			server: {
				...server,
				contextDeclared: a['context-tokens'] ? Number(a['context-tokens']) : null,
			},
			repair: 'none (counts are before any repair)',
			probe,
			checks,
			replays: rows,
			summary: { ...summary, fakeToolCallsAll: fakeAll },
			bar,
		}
		const out =
			a.out ??
			`replay-result-${a.model.replace(/[^\w.-]+/g, '_')}-${Date.now()}${a.loader ? '-loader' : ''}.json`
		writeFileSync(out, JSON.stringify(result, null, 2))
		console.log(
			`\n${a.model}${a.loader ? ' (via tool loader)' : ''}: replays ${summary.matched}/${rows.length} matched (bar ${REPLAY_BAR}/${REPLAYS_EXPECTED}), checks ${checks.filter((c) => c.pass).length}/${checks.length}, probe ${probe.pass ? 'pass' : probe.skipped ? 'skipped' : 'FAIL'}, fake calls ${fakeAll}\ncontext the server ran with: ${server.contextTokens ?? 'not reported'} (${server.contextSource})\nfailure reasons: ${JSON.stringify(summary.failureReasons)}\nresult: ${out}\nbar: ${bar.passed ? 'PASSED' : 'NOT PASSED'}`,
		)
		return bar.passed ? 0 : 1
	} finally {
		await proxy?.stop()
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().then((code) => process.exit(code ?? 0))
}
