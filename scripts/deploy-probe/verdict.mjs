// Pure logic of the deploy probe: how one answer is classified and how a run becomes a verdict.
// No network, no clock, so the test can feed it rows. See probe.mjs for the part that sends requests.

export const REQUEST_TIMEOUT_MS = 2000
export const TICK_MS = 250
/** The path whose answers decide the verdict. /api/ready rows are context only. */
export const COUNTED_PATH = '/api/objects?limit=1'
export const READY_PATH = '/api/ready'

/** ok, http_error, timeout, conn_error or throttled. A slow answer is a timeout, like the bet says. */
export function classify({ status, error, latencyMs }) {
	if (error === 'timeout') return 'timeout'
	if (error) return 'conn_error'
	if (latencyMs >= REQUEST_TIMEOUT_MS) return 'timeout'
	if (status === 429) return 'throttled'
	if (status >= 200 && status < 300) return 'ok'
	return 'http_error'
}

export function isFailure(row) {
	return row.outcome !== 'ok'
}

/** Does the commit header name the commit this run is for? Either side may be a short sha. */
export function matchesSha(commit, sha) {
	if (!commit || !sha) return false
	return commit.startsWith(sha) || sha.startsWith(commit)
}

/**
 * Tracks, per domain, when the new copy first answered. The old copy of a first-ever run does not
 * send the header, so the baseline is whatever the first answer carried (possibly nothing).
 * The flip is the first answer whose commit is the run's own sha, or any other non-empty commit
 * that differs from the baseline (a later push already took over).
 * A run whose very first answer already carries its own sha started after the cutover: late.
 */
export function createFlipTracker(sha) {
	let baseline
	let seenAny = false
	let flipTs = null
	let late = false
	return {
		observe(ts, commit) {
			if (!seenAny) {
				seenAny = true
				baseline = commit || ''
				if (matchesSha(commit, sha)) {
					late = true
					flipTs = ts
				}
				return flipTs !== null
			}
			if (flipTs === null && commit && (matchesSha(commit, sha) || commit !== baseline)) {
				flipTs = ts
			}
			return flipTs !== null
		},
		get flipTs() {
			return flipTs
		},
		get late() {
			return late
		},
	}
}

/** Nearest-rank 99th percentile of a list of numbers. */
export function p99(values) {
	if (values.length === 0) return 0
	const sorted = [...values].sort((a, b) => a - b)
	return sorted[Math.max(0, Math.ceil(sorted.length * 0.99) - 1)]
}

/**
 * The longest run of failed requests in a row, in milliseconds: from the send time of its first
 * failure to the send time of the next answer that was fine (or one tick after the last failure
 * when the run ends in failure).
 */
export function longestFailureStreakMs(rows) {
	const sorted = [...rows].sort((a, b) => a.sentMs - b.sentMs)
	let best = 0
	let start = null
	let last = null
	for (const row of sorted) {
		if (isFailure(row)) {
			if (start === null) start = row.sentMs
			last = row.sentMs
		} else if (start !== null) {
			best = Math.max(best, row.sentMs - start)
			start = null
		}
	}
	if (start !== null) best = Math.max(best, last - start + TICK_MS)
	return best
}

/**
 * rows: every request, with sentMs (epoch ms), domain, path, outcome, latency_ms, commit.
 * tracker: per domain, the object createFlipTracker returned.
 * Verdict, in this order:
 *  - inconclusive when a domain never got one good answer (the probe could not reach the app,
 *    for instance a wrong key), since every request then fails for a reason that is not the deploy;
 *  - red when any counted request failed on either domain;
 *  - inconclusive when the run began after the cutover, or the new copy was not seen in the cap;
 *  - green otherwise.
 */
export function summarize({ runKind, sha, domains, rows, trackers }) {
	const out = {}
	const reasons = []
	let anyFailure = false
	for (const domain of domains) {
		const counted = rows.filter((r) => r.domain === domain && r.path === COUNTED_PATH)
		const failures = counted.filter(isFailure)
		const tracker = trackers[domain]
		anyFailure ||= failures.length > 0
		out[domain] = {
			requests: counted.length,
			failures: failures.length,
			throttled: failures.filter((r) => r.outcome === 'throttled').length,
			max_latency_ms: counted.reduce((m, r) => Math.max(m, r.latency_ms), 0),
			p99_ms: p99(counted.map((r) => r.latency_ms)),
			longest_failure_streak_ms: longestFailureStreakMs(counted),
			first_seen_new_commit_ts:
				tracker?.flipTs != null ? new Date(tracker.flipTs).toISOString() : null,
		}
		if (counted.length === 0 || counted.every(isFailure)) {
			reasons.push(`${domain}: no good answer at all, the probe could not reach the app`)
		} else if (tracker?.late) {
			reasons.push(`${domain}: the new commit answered on the first sample, the run started late`)
		} else if (tracker?.flipTs == null) {
			reasons.push(`${domain}: the new commit was not seen before the time cap`)
		}
	}
	const unreachable = reasons.some((r) => r.includes('could not reach'))
	let verdict
	if (unreachable) verdict = 'inconclusive'
	else if (anyFailure) verdict = 'red'
	else if (reasons.length > 0) verdict = 'inconclusive'
	else verdict = 'green'
	return { run_kind: runKind, sha, domains: out, verdict, ...(reasons.length ? { reasons } : {}) }
}

export const CSV_COLUMNS = [
	'ts_utc',
	'domain',
	'path',
	'status',
	'outcome',
	'latency_ms',
	'commit',
	'via_cf',
	'run_kind',
]

export function toCsv(rows, runKind) {
	const sorted = [...rows].sort((a, b) => a.sentMs - b.sentMs)
	const lines = [CSV_COLUMNS.join(',')]
	for (const r of sorted) {
		lines.push(
			[
				new Date(r.sentMs).toISOString(),
				r.domain,
				r.path,
				r.status,
				r.outcome,
				r.latency_ms,
				r.commit,
				r.via_cf,
				runKind,
			]
				.map((v) => (String(v).includes(',') ? `"${v}"` : v))
				.join(','),
		)
	}
	return `${lines.join('\n')}\n`
}

export function summaryMarkdown(summary) {
	const icon = { green: 'GREEN', red: 'RED', inconclusive: 'INCONCLUSIVE' }[summary.verdict]
	const lines = [
		`## Deploy probe: ${icon}`,
		'',
		`Run kind: ${summary.run_kind}. Commit: ${summary.sha}.`,
		'',
		'| Domain | Requests | Failures | Throttled | Longest failure streak (ms) | Max latency (ms) | p99 (ms) | New commit first seen |',
		'| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
	]
	for (const [domain, d] of Object.entries(summary.domains)) {
		lines.push(
			`| ${domain} | ${d.requests} | ${d.failures} | ${d.throttled} | ${d.longest_failure_streak_ms} | ${d.max_latency_ms} | ${d.p99_ms} | ${d.first_seen_new_commit_ts ?? 'not seen'} |`,
		)
	}
	if (summary.reasons) lines.push('', ...summary.reasons.map((r) => `- ${r}`))
	lines.push(
		'',
		'The probe sends short GET requests only. A green run means no failed short request. Streams and tool calls that outlast the 15 second drain are still cut and reconnect.',
	)
	return `${lines.join('\n')}\n`
}
