// Runs the recorded replays and judges each run against what the strong model did.
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TOOLS, tokenCount } from './checks.mjs'
import { HERE } from './cli-runner.mjs'
import { checkFields, deepContains, fakeCalls, repetitionLoop } from './detect.mjs'

const READ = /^(get|list|search|query|traverse)_/
// Keeps a result row readable: a write input longer than 1500 characters is cut.
const clip = (v) => {
	const t = JSON.stringify(v)
	return t.length > 1500 ? { truncated: t.slice(0, 1500) } : v
}
const schemaOf = new Map(TOOLS.map((t) => [t.name, t.inputSchema]))

export function loadReplays(dir = join(HERE, 'replays')) {
	return readdirSync(dir)
		.filter((f) => f.endsWith('.json'))
		.sort()
		.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')))
}

// Expands each replay into its runs: 30 in the shipped set.
export const expandRuns = (replays) =>
	replays.flatMap((r) => Array.from({ length: r.runs ?? 1 }, (_, i) => ({ replay: r, run: i + 1 })))

// What the run attempted. Reads come from the recording, writes were refused by the stub.
function judge(replay, s, attempts) {
	const reasons = []
	const detail = []
	const wrote = attempts.filter((a) => a.kind === 'write')
	const toolCalls = s.calls.filter((c) => !['load_tool'].includes(c.tool))
	const expect = replay.expect ?? {}

	const wrong = []
	const empty = []
	for (const c of toolCalls) {
		const schema = schemaOf.get(c.tool)
		if (!schema) continue
		for (const p of checkFields(schema, c.input ?? {})) {
			const row = `${c.tool}.${p.path || '(input)'}: ${p.kind}`
			;(p.kind === 'empty' ? empty : wrong).push(row)
		}
	}
	if (wrong.length) reasons.push('wrong_fields')
	if (empty.length) reasons.push('empty_fields')

	const fake = fakeCalls(s.texts)
	if (fake > 0) reasons.push('fake_call')
	const loop = repetitionLoop(s.finalText) || s.texts.some(repetitionLoop)
	if (loop) reasons.push('repetition_loop')
	if (s.timedOut) reasons.push('timeout')
	else if (s.cliError) reasons.push('cli_error')

	const needsCalls = (expect.mustRead?.length ?? 0) + (expect.mustWrite?.length ?? 0) > 0
	if (!s.cliError && needsCalls && toolCalls.length === 0) reasons.push('no_tool_effect')

	const mismatch = (msg) => {
		detail.push(msg)
		if (!reasons.includes('expectation_mismatch')) reasons.push('expectation_mismatch')
	}
	const wanted = (list, want) =>
		list.some(
			(a) => (!want.tool || a.tool === want.tool) && deepContains(a.input, want.contains ?? {}),
		)
	for (const w of expect.mustWrite ?? []) {
		if (!wanted(wrote, w))
			mismatch(`missing write ${w.tool}${w.contains ? ` ${JSON.stringify(w.contains)}` : ''}`)
	}
	for (const w of expect.mustNotWrite ?? []) {
		if (wanted(wrote, w))
			mismatch(`forbidden write ${w.tool ?? ''} ${JSON.stringify(w.contains ?? {})}`)
	}
	if (expect.noWrites && wrote.length > 0)
		mismatch(`${wrote.length} write attempt(s), expected none`)
	if (expect.maxWrites !== undefined && wrote.length > expect.maxWrites) {
		mismatch(`${wrote.length} write attempts, cap ${expect.maxWrites}`)
	}
	for (const name of expect.mustRead ?? []) {
		if (!toolCalls.some((c) => c.tool === name)) mismatch(`never called ${name}`)
	}
	for (const re of expect.finalMatches ?? []) {
		if (!new RegExp(re, 'i').test(s.finalText)) mismatch(`final answer lacks /${re}/`)
	}
	for (const re of expect.finalNotMatches ?? []) {
		if (new RegExp(re, 'i').test(s.finalText)) mismatch(`final answer has /${re}/`)
	}
	return {
		match: reasons.length === 0,
		reasons,
		detail,
		wrongFields: wrong,
		emptyFields: empty,
		fakeToolCalls: fake,
	}
}

// ctx: { run(name, prompt, servers), workdir, loaderCfg }
export async function runReplay(ctx, { replay, run }) {
	const name = `${replay.id}-${run}`
	const attemptsFile = join(ctx.workdir, `attempts-${name}.jsonl`)
	const specFile = join(ctx.workdir, `spec-${name}.json`)
	writeFileSync(specFile, JSON.stringify({ tools: TOOLS, tape: replay.tape ?? {}, attemptsFile }))
	const servers = {
		maskin: { command: 'node', args: [join(HERE, 'stub-mcp.mjs'), specFile] },
		...(ctx.loaderCfg ? { toolloader: ctx.loaderCfg } : {}),
	}
	const s = await ctx.run(name, replay.prompt, servers)
	const attempts = existsSync(attemptsFile)
		? readFileSync(attemptsFile, 'utf8')
				.split('\n')
				.filter(Boolean)
				.map((l) => JSON.parse(l))
		: []
	const verdict = judge(replay, s, attempts)
	rmSync(specFile, { force: true })
	return {
		id: replay.id,
		run,
		set: replay.set,
		...verdict,
		toolCalls: s.calls.map((c) => c.tool),
		writesAttempted: attempts.filter((a) => a.kind === 'write').length,
		writes: attempts
			.filter((a) => a.kind === 'write')
			.map((a) => ({ tool: a.tool, input: clip(a.input) })),
		unmatchedReads: attempts.filter((a) => a.kind === 'read' && !a.matched).length,
		assistantTurns: s.turns,
		ms: s.ms,
		msPerReply: s.turns > 0 ? Math.round(s.ms / s.turns) : null,
		tokens: tokenCount(s),
		finalText: s.finalText.replace(/\s+/g, ' ').slice(0, 300),
	}
}

export function summarise(rows) {
	const count = (reason) => rows.filter((r) => r.reasons.includes(reason)).length
	return {
		replays: rows.length,
		matched: rows.filter((r) => r.match).length,
		fakeToolCalls: rows.reduce((n, r) => n + r.fakeToolCalls, 0),
		failureReasons: {
			wrong_fields: count('wrong_fields'),
			empty_fields: count('empty_fields'),
			fake_call: count('fake_call'),
			repetition_loop: count('repetition_loop'),
			no_tool_effect: count('no_tool_effect'),
			expectation_mismatch: count('expectation_mismatch'),
			cli_error: count('cli_error'),
			timeout: count('timeout'),
		},
	}
}
