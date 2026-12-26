// Deploy probe. Hits the live app four times a second per domain around a push to main and says
// whether any request failed. Plain Node, no dependencies. Spec: zero-downtime deploys tech spec
// rev 2.2, section 7.
//
//   MASKIN_PROBE_API_KEY, MASKIN_PROBE_WORKSPACE_ID   required (GitHub secrets)
//   PROBE_SHA        commit this run is for (GITHUB_SHA)
//   PROBE_RUN_KIND   deploy (default), migration or control
//   PROBE_DOMAINS    comma list, default https://maskin.io,https://maskin.sindre.ai
//   PROBE_OUT_DIR    where probe.csv and summary.json go, default ./probe-out
//   PROBE_MAX_MINUTES hard cap, default 25
//   PROBE_AFTER_FLIP_S seconds to keep going after the new commit is first seen, default 60

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
	COUNTED_PATH,
	READY_PATH,
	REQUEST_TIMEOUT_MS,
	TICK_MS,
	classify,
	createFlipTracker,
	summarize,
	summaryMarkdown,
	toCsv,
} from './verdict.mjs'

const env = process.env
const apiKey = env.MASKIN_PROBE_API_KEY
const workspaceId = env.MASKIN_PROBE_WORKSPACE_ID
if (!apiKey || !workspaceId) {
	const missing = [
		!apiKey && 'MASKIN_PROBE_API_KEY',
		!workspaceId && 'MASKIN_PROBE_WORKSPACE_ID',
	].filter(Boolean)
	console.error(
		`::error::The deploy probe cannot run: ${missing.join(' and ')} not set. Infra & DevOps creates the probe workspace, actor and these two secrets. Nothing was probed.`,
	)
	process.exit(2)
}

const sha = env.PROBE_SHA || env.GITHUB_SHA || ''
const runKind = env.PROBE_RUN_KIND || 'deploy'
const domains = (env.PROBE_DOMAINS || 'https://maskin.io,https://maskin.sindre.ai')
	.split(',')
	.map((d) => d.trim().replace(/\/$/, ''))
	.filter(Boolean)
const outDir = env.PROBE_OUT_DIR || 'probe-out'
const capMs = Number(env.PROBE_MAX_MINUTES || 25) * 60_000
const afterFlipMs = Number(env.PROBE_AFTER_FLIP_S || 60) * 1000
if (!sha || !domains.length || !Number.isFinite(capMs) || !Number.isFinite(afterFlipMs)) {
	console.error('::error::Bad probe settings (PROBE_SHA, PROBE_DOMAINS, PROBE_MAX_MINUTES).')
	process.exit(2)
}

mkdirSync(outDir, { recursive: true })
const rows = []
const trackers = Object.fromEntries(domains.map((d) => [d, createFlipTracker(sha)]))
const inFlight = new Set()
const startedAt = Date.now()
let finished = false

async function request(domain, path, counted) {
	const sentMs = Date.now()
	let status = 0
	let error = null
	let commit = ''
	let viaCf = false
	try {
		const res = await fetch(`${domain}${path}`, {
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			headers: counted
				? { Authorization: `Bearer ${apiKey}`, 'X-Workspace-Id': workspaceId }
				: undefined,
			redirect: 'manual',
		})
		status = res.status
		commit = res.headers.get('x-maskin-commit') || ''
		viaCf = res.headers.has('cf-ray')
		await res.arrayBuffer()
	} catch (err) {
		error = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'conn_error'
	}
	const latency_ms = Date.now() - sentMs
	const outcome = classify({ status, error, latencyMs: latency_ms })
	rows.push({ sentMs, domain, path, status, outcome, latency_ms, commit, via_cf: viaCf })
	if (counted && status > 0) trackers[domain].observe(sentMs, commit)
}

const ticking = new Map()
let tickCount = 0
function tick() {
	tickCount += 1
	for (const domain of domains) {
		if (!ticking.get(domain)) continue
		// Open loop: send without waiting for the previous answer.
		const counted = request(domain, COUNTED_PATH, true)
		inFlight.add(counted)
		counted.finally(() => inFlight.delete(counted))
		if (tickCount % 4 === 0) {
			const ready = request(domain, READY_PATH, false)
			inFlight.add(ready)
			ready.finally(() => inFlight.delete(ready))
		}
	}
}

function domainDone(domain) {
	const flip = trackers[domain].flipTs
	return flip !== null && Date.now() - flip >= afterFlipMs
}

async function finish(reason) {
	if (finished) return
	finished = true
	clearInterval(timer)
	console.log(`Stopping: ${reason}`)
	await Promise.race([
		Promise.allSettled([...inFlight]),
		new Promise((r) => setTimeout(r, REQUEST_TIMEOUT_MS + 500)),
	])
	const summary = summarize({ runKind, sha, domains, rows, trackers })
	writeFileSync(join(outDir, 'probe.csv'), toCsv(rows, runKind))
	writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
	const markdown = summaryMarkdown(summary)
	if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown)
	console.log(markdown)
	console.log(`::notice::Deploy probe verdict: ${summary.verdict}`)
	// A red deploy run turns the check on the commit red, which is how a person reads it. Control and
	// migration runs are expected to show failures, so they never fail the job.
	process.exit(summary.verdict === 'red' && runKind === 'deploy' ? 1 : 0)
}

for (const d of domains) ticking.set(d, true)
const timer = setInterval(() => {
	for (const d of domains) if (ticking.get(d) && domainDone(d)) ticking.set(d, false)
	if (Date.now() - startedAt >= capMs) return void finish('time cap reached')
	if (domains.every((d) => !ticking.get(d))) return void finish('new commit seen on every domain')
	tick()
}, TICK_MS)
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void finish(signal))
console.log(`Probing ${domains.join(', ')} for ${sha} (${runKind})`)
