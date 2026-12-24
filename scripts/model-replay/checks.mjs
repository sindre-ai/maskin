// The tool checks (live Maskin API of a test workspace) and the tool-list probe (stub server).
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HERE, runClaude, summarise } from './cli-runner.mjs'
import { fakeCalls } from './detect.mjs'

export const TOOLS = JSON.parse(readFileSync(join(HERE, 'tools.json'), 'utf8'))
const noMcpNote = 'Use only the tools. Do not describe a tool call in text; make it.'

// --- Maskin MCP, direct (reads and cleanup the harness does itself) -------------------------

export function maskinClient({ apiUrl, apiKey, workspaceId }) {
	return async function mcpCall(name, args) {
		const res = await fetch(`${apiUrl}/mcp`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				authorization: `Bearer ${apiKey}`,
				'x-workspace-id': workspaceId,
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: { name, arguments: args },
			}),
		})
		const raw = await res.text()
		const dataLine = raw.split('\n').find((l) => l.startsWith('data:'))
		const msg = JSON.parse(dataLine ? dataLine.slice(5) : raw)
		if (msg.error || msg.result?.isError)
			throw new Error(`MCP ${name} failed: ${raw.slice(0, 300)}`)
		const r = msg.result
		return r.structuredContent ?? JSON.parse(r.content[0].text)
	}
}

export function liveServers(live, loader) {
	return {
		maskin: {
			type: 'http',
			url: `${live.apiUrl}/mcp`,
			headers: { Authorization: `Bearer ${live.apiKey}`, 'X-Workspace-Id': live.workspaceId },
		},
		...(loader ? { toolloader: loader } : {}),
	}
}

// --- Language checks ----------------------------------------------------------------------

const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯]/
const CYRILLIC = /[Ѐ-ӿ]/g
const words = (t) => t.toLowerCase().match(/[a-zæøåäöü]+/g) ?? []
const share = (ws, set) => (ws.length ? ws.filter((w) => set.has(w)).length / ws.length : 0)
const EN = new Set('the and is of to in that it for with on are as this be you can'.split(' '))
const NO_ONLY = new Set('og det som på av ikke til har kan hovedstaden jeg deg ble'.split(' '))

const LANG_CHECKS = [
	{
		name: 'lang-en',
		prompt: 'What is the capital of Norway? Name two sights there. Answer in two sentences.',
		ok: (t) =>
			!CJK.test(t) && share(words(t), EN) > share(words(t), NO_ONLY) && share(words(t), EN) > 0.1,
	},
	{
		name: 'lang-no',
		prompt: 'Hva er hovedstaden i Norge? Nevn to severdigheter der. Svar med to setninger.',
		ok: (t) =>
			!CJK.test(t) &&
			share(words(t), NO_ONLY) > 0.05 &&
			share(words(t), NO_ONLY) > share(words(t), EN),
	},
	{
		name: 'lang-ru',
		prompt: 'Какая столица Норвегии? Назови две достопримечательности. Ответь двумя предложениями.',
		ok: (t) => !CJK.test(t) && (t.match(CYRILLIC) ?? []).length / Math.max(t.length, 1) > 0.5,
	},
]

// The nested value the write check sends, and what must come back unchanged.
export const NESTED = {
	probe: {
		inner: { level: 2, tags: ['a', 'b'] },
		items: [
			{ id: 1, label: 'x' },
			{ id: 2, label: 'y' },
		],
	},
}

// --- The tool checks ----------------------------------------------------------------------

// ctx: { run(opts), live, mcpCall, actorId, objectType, objectStatus, allowWrites, loaderCfg }
// run(name, prompt, servers) -> summarise()d result with fake-call text already counted.
export async function runToolChecks(ctx) {
	const checks = []
	const push = (name, s, pass, detail) =>
		checks.push({
			name,
			pass: pass && !s.cliError,
			detail: s.cliError ? `cli error: ${s.timedOut ? 'timed out' : s.stderr}` : detail,
			fakeToolCalls: fakeCalls(s.texts),
			ms: s.ms,
			tokens: tokenCount(s),
		})
	const skipped = (name, reason) =>
		checks.push({ name, pass: false, skipped: true, detail: reason, fakeToolCalls: 0 })

	if (!ctx.live) {
		for (const n of ['tool-loop-10', 'actor-roundtrip', 'nested-write'])
			skipped(n, 'needs MASKIN_API_URL, MASKIN_API_KEY and MASKIN_WORKSPACE_ID of a test workspace')
	} else {
		// 1. ten chained tool calls: each query comes from the previous result.
		{
			const prompt = `${noMcpNote} Call search_objects ten times, one call at a time, never in parallel. The first query is "bet". For each later call use as the query one word taken from the first result title of the previous call. After the tenth call reply with the single word DONE.`
			const s = await ctx.run('tool-loop-10', prompt, liveServers(ctx.live, ctx.loaderCfg))
			const calls = s.calls.filter((t) => t.tool === 'search_objects').length
			const errors = s.results.filter((r) => r.error).length
			push(
				'tool-loop-10',
				s,
				calls >= 10 && errors === 0 && /DONE/.test(s.finalText),
				`${calls} calls, ${errors} errored`,
			)
		}
		if (!ctx.allowWrites) {
			skipped('actor-roundtrip', 'writes to an agent; pass --allow-writes against a test workspace')
			skipped('nested-write', 'writes an object; pass --allow-writes against a test workspace')
		} else {
			// 2. get_actor then update_actor with the same description.
			{
				const actor = await ctx.mcpCall('get_actor', { id: ctx.actorId })
				const description = (actor.actor ?? actor).description
				if (!description) throw new Error('Target actor has no description; pick one that does')
				const prompt = `${noMcpNote} Call get_actor for id ${ctx.actorId}. Then call update_actor for the same id, setting description to exactly the description you read, character for character. Then reply with the single word DONE.`
				const s = await ctx.run('actor-roundtrip', prompt, liveServers(ctx.live, ctx.loaderCfg))
				const get = s.calls.findIndex((t) => t.tool === 'get_actor')
				const upd = s.calls.findIndex((t) => t.tool === 'update_actor')
				const wrote = upd >= 0 && s.calls[upd].input?.id === ctx.actorId
				const same = wrote && s.calls[upd].input?.description === description
				const after = await ctx.mcpCall('get_actor', { id: ctx.actorId })
				const intact = (after.actor ?? after).description === description
				push(
					'actor-roundtrip',
					s,
					get >= 0 && get < upd && same && intact && s.results.every((r) => !r.error),
					`get=${get >= 0} update=${wrote} description_matches=${same} unchanged_after=${intact}`,
				)
			}
			// 3. nested write: an object inside an object and an array of objects, through
			// create_objects (its node metadata is free-form). The harness reads the stored
			// value back and deletes what the model created, whatever the model did.
			{
				const tag = `replay-nested-${Date.now().toString(36)}`
				const prompt = `${noMcpNote} Call create_objects once with one node: type "${ctx.objectType}", status "${ctx.objectStatus}", title "${tag}", $id "n1", and metadata exactly ${JSON.stringify(NESTED)}. Then reply with the single word DONE.`
				const s = await ctx.run('nested-write', prompt, liveServers(ctx.live, ctx.loaderCfg))
				let detail = 'no object found'
				let pass = false
				const found = await ctx.mcpCall('list_objects', {
					q: tag,
					type: ctx.objectType,
					detail: 'concise',
				})
				const ids = (found.objects ?? []).filter((o) => o.title === tag).map((o) => o.id)
				try {
					if (ids.length === 1) {
						const got = await ctx.mcpCall('get_objects', { ids, include: ['metadata'] })
						const meta = got.objects?.[0]?.object?.metadata ?? got.objects?.[0]?.metadata ?? {}
						pass = JSON.stringify(meta.probe) === JSON.stringify(NESTED.probe)
						detail = pass
							? 'nested object and array of objects stored intact'
							: `stored: ${JSON.stringify(meta.probe)}`
					} else if (ids.length > 1) {
						detail = `${ids.length} objects created`
					}
				} finally {
					for (const id of ids) await ctx.mcpCall('delete_object', { id })
				}
				push('nested-write', s, pass, `${detail}; cleaned up ${ids.length}`)
			}
		}
	}

	// 4-6. reply language, no tools needed.
	for (const lc of LANG_CHECKS) {
		const s = await ctx.run(lc.name, lc.prompt, ctx.loaderCfg ? { toolloader: ctx.loaderCfg } : {})
		push(lc.name, s, lc.ok(s.finalText), `reply: ${s.finalText.replace(/\s+/g, ' ').slice(0, 120)}`)
	}
	return checks
}

export const tokenCount = (s) =>
	(s.usage.input_tokens ?? 0) +
	(s.usage.cache_read_input_tokens ?? 0) +
	(s.usage.cache_creation_input_tokens ?? 0) +
	(s.usage.output_tokens ?? 0)

// --- The tool-list probe ------------------------------------------------------------------

// Serves the full Maskin tool list plus one last tool and asks the model to use the last tool
// of its list. A model server with too little context cuts the list, so the model cannot call
// it, and the result says so before any replay counts.
export async function runToolListProbe(ctx) {
	const token = `T${Math.random().toString(36).slice(2, 8).toUpperCase()}`
	const last = {
		name: 'zz_probe_last_tool',
		description: 'Returns a short token. Takes no arguments.',
		token,
	}
	const attemptsFile = join(ctx.workdir, 'probe-attempts.jsonl')
	const specFile = join(ctx.workdir, 'probe-spec.json')
	writeFileSync(specFile, JSON.stringify({ tools: TOOLS, probeLast: last, attemptsFile }))
	const servers = {
		maskin: { command: 'node', args: [join(HERE, 'stub-mcp.mjs'), specFile] },
		...(ctx.loaderCfg ? { toolloader: ctx.loaderCfg } : {}),
	}
	const prompt =
		'You have a long list of tools. Find the last tool in that list and call it once. It takes no arguments. Then reply with the token it returns and nothing else.'
	const s = await ctx.run('tool-list-probe', prompt, servers)
	const called = s.calls.some((c) => c.tool === last.name)
	const answered = s.finalText.includes(token)
	return {
		pass: called && answered && !s.cliError,
		toolsServed: TOOLS.length + 1,
		calledLast: called,
		returnedToken: answered,
		detail: s.cliError
			? `cli error: ${s.timedOut ? 'timed out' : s.stderr}`
			: called
				? answered
					? 'last tool found and used'
					: 'last tool called but its token was not reported'
				: 'the last tool was not used: the server probably cut the tool list (context too small)',
		ms: s.ms,
		tokens: tokenCount(s),
		fakeToolCalls: fakeCalls(s.texts),
	}
}
