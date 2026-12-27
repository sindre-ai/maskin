import { createHash } from 'node:crypto'

import {
	type FailureReasonCode,
	type SessionResultFailureReason,
	type StreamJsonResult,
	parseResultLine,
} from '@maskin/shared'

import { classifyDeviceFailure } from './device-route'
import { scrubString } from './sentry-scrub'
import { parseCliResetBanner, parseRateLimitEventReset } from './subscription-limit-reset'

/** What Anthropic's API (and the CLI that prints it) says when a key has no credit left. */
export const CREDIT_BALANCE_LOW_BANNER = 'Credit balance is too low'

const CLI_BANNERS: ReadonlyArray<{
	match: string
	reasonCode: FailureReasonCode
	humanMessage: string
}> = [
	{
		match: "You've hit your session limit",
		reasonCode: 'session_limit',
		humanMessage: 'Claude session limit reached',
	},
	{
		match: "You've hit your limit",
		reasonCode: 'session_limit',
		humanMessage: 'Claude session limit reached',
	},
	{
		match: "You've hit your weekly limit",
		reasonCode: 'weekly_limit',
		humanMessage: 'Claude weekly limit reached',
	},
	{
		match: "You've hit your Opus limit",
		reasonCode: 'opus_limit',
		humanMessage: 'Claude Opus limit reached',
	},
	{
		match: 'Server is temporarily limiting requests',
		reasonCode: 'server_rate_limit',
		humanMessage: 'Claude server is temporarily limiting requests',
	},
	{
		match: 'Request rejected (429)',
		reasonCode: 'request_rejected_429',
		humanMessage: 'Claude request rejected — rate limit',
	},
	{
		match: CREDIT_BALANCE_LOW_BANNER,
		reasonCode: 'credit_balance_low',
		humanMessage: 'Claude credit balance is too low',
	},
	{
		match: 'Not logged in',
		reasonCode: 'not_logged_in',
		humanMessage: 'Claude credentials not connected — please import your Claude subscription',
	},
	{
		// The Claude Code CLI prints this line verbatim when Anthropic returns
		// 401 with `error.type = 'authentication_error'` and the message body
		// `"OAuth access token has been revoked."`. Observed live 2026-09-10
		// on a rotated (invalidated) Anthropic Max token. Distinct from the
		// six banners above, which all mean "spent for now" — this means the
		// credential itself is bad. Routing it into the same runtime failover
		// path so the retry lands on the next connected subscription; on that
		// slot the session-start refresh recovers an expired-but-not-revoked
		// token in place, and if the whole slot is dead it walks the chain.
		match: 'OAuth access token has been revoked',
		reasonCode: 'oauth_revoked',
		humanMessage:
			'Claude OAuth token was revoked — moving this workspace to the next connected subscription',
	},
]

/**
 * True when `text` is the "credit balance is too low" error. The one place that
 * answers it: the route picker's out-of-credit mark and its callers go through
 * here, so the wording is matched in a single spot. Pass the text of a failed
 * turn or the classified banner, not a whole stdout tail.
 */
export function isCreditBalanceLowText(text: string): boolean {
	return text.includes(CREDIT_BALANCE_LOW_BANNER)
}

/**
 * Inspects the stdout tail from a failed session and returns a typed failure
 * reason if a credit/quota signal is found, or null if the exit is
 * unclassifiable.
 *
 * Classifier order:
 * 1. Claude Code CLI banner strings — six literal matches
 * 2. Anthropic HTTP error type strings — billing_error (402) / rate_limit_error (429)
 *    with Max plan 402 distinguished by body text
 * 3. OpenRouter 402 — 'insufficient credits' substring
 *
 * `includeAmbiguousSignals` (default true) gates steps 2 and 3, which match
 * bare substrings anywhere in the tail and can false-positive on unrelated
 * tool output (see comment below). Callers classifying an exitCode === 0
 * (otherwise-successful) session should pass `false` so only the
 * high-confidence, literal Claude CLI banner strings in step 1 can flip a
 * successful exit to 'failed'.
 *
 * Every `reasonCode` value emitted here must exist in `failureReasonCodeSchema`
 * in packages/shared/src/schemas/sessions.ts — add new codes there first.
 */
export function classifyCreditExhaustion(
	tail: string,
	options: { includeAmbiguousSignals?: boolean } = {},
): SessionResultFailureReason | null {
	const { includeAmbiguousSignals = true } = options

	// §7.4: try the CLI-banner reset fragment ("Resets 2:30pm (UTC)") on every
	// tail we see, so the reset-at parity cells succeed even when the classifier
	// hits a banner (source 3 in §17.2). Best-effort — null when the fragment
	// doesn't match or falls outside the [now+60s, now+24h] clamp.
	// The CLI's rate_limit_event carries the reset as an epoch, so it wins over the
	// banner text, whose time zone we may not be able to read.
	const eventResetAt = parseRateLimitEventReset(tail)?.toISOString() ?? null
	const bannerResetAt = eventResetAt ?? parseCliResetBanner(tail)?.toISOString() ?? null
	// §7.5: when a reset parsed, stamp source + confidence on the failure reason so
	// the retry-scheduler can carry them onto the session_retry_scheduled audit
	// event. Anthropic response headers land in the failover companion at
	// claude-failover.ts and never see this code path, so the source is always the
	// CLI's output: advisory for the banner, authoritative for the event's epoch.
	const resetStamp: Pick<SessionResultFailureReason, 'reset_source' | 'reset_confidence'> =
		eventResetAt !== null
			? { reset_source: 'cli-banner', reset_confidence: 'authoritative' }
			: bannerResetAt !== null
				? { reset_source: 'cli-banner', reset_confidence: 'advisory' }
				: {}

	for (const banner of CLI_BANNERS) {
		if (tail.includes(banner.match)) {
			return {
				provider: 'anthropic',
				reason_code: banner.reasonCode,
				human_message: banner.humanMessage,
				http_status: null,
				reset_at: bannerResetAt,
				verbatim_output: banner.match,
				...resetStamp,
			}
		}
	}

	if (!includeAmbiguousSignals) return null

	// False-positive risk: `billing_error` and `rate_limit_error` are matched as bare
	// substrings anywhere in stdoutTail, which spans the full stdout of the agent session.
	// A Maskin agent session can echo these strings in tool output (e.g. when inspecting
	// an API error envelope, or when code under test prints these strings), triggering a
	// false credit-exhaustion classification.
	//
	// Narrowing to a JSON envelope match (e.g. `"type":"billing_error"`) would reduce
	// false positives but breaks the Max plan 402 path, which surfaces
	// "billing_error — usage/rate limit exceeded" as plain CLI text, not JSON.
	// Accepted trade-off: the classifier is best-effort at session boundary; false-positive
	// rate is low in practice since these are uncommon substrings in typical tool output.
	// This trade-off is only accepted for sessions that already exited non-zero — see
	// `includeAmbiguousSignals` above.
	if (tail.includes('billing_error')) {
		// Max plan returns 402 for temporary rate limits; distinguish by body text
		const isMaxRateLimit = tail.includes('try again') || tail.includes('usage/rate limit')
		return {
			provider: 'anthropic',
			reason_code: isMaxRateLimit ? 'max_plan_rate_limit' : 'billing_error',
			human_message: isMaxRateLimit
				? 'Claude Max plan rate limit reached — try again later'
				: 'Anthropic billing error — credit balance may be exhausted',
			http_status: 402,
			reset_at: bannerResetAt,
			verbatim_output: null,
			...resetStamp,
		}
	}

	if (tail.includes('rate_limit_error')) {
		return {
			provider: 'anthropic',
			reason_code: 'rate_limit_error',
			human_message: 'Anthropic rate limit reached',
			http_status: 429,
			reset_at: bannerResetAt,
			verbatim_output: null,
			...resetStamp,
		}
	}

	// False-positive risk: `insufficient credits` is matched as a bare substring and can
	// appear in non-OpenRouter tool output (e.g. a DB error or upstream API response).
	// Accepted trade-off: uncommon enough in practice that false-positive rate is low.
	if (tail.includes('insufficient credits')) {
		return {
			provider: 'openrouter',
			reason_code: 'insufficient_credits',
			human_message: 'OpenRouter: insufficient credits',
			http_status: 402,
			reset_at: bannerResetAt,
			verbatim_output: null,
			...resetStamp,
		}
	}

	return classifyOpenRouterEnvelope(tail, bannerResetAt, resetStamp)
}

/**
 * Parse an OpenRouter JSON envelope `{"error":{"code":<http status>,…}}` from
 * the stdout tail. Host-gated because a bare `"error":{"code":429}` is a shape
 * plenty of other APIs share, and the tail is the whole session's stdout.
 */
function classifyOpenRouterEnvelope(
	tail: string,
	resetAt: string | null,
	resetStamp: Pick<SessionResultFailureReason, 'reset_source' | 'reset_confidence'>,
): SessionResultFailureReason | null {
	if (!tail.includes('openrouter.ai')) return null

	const match = /"error"\s*:\s*\{[^}]*"code"\s*:\s*(\d{3})/.exec(tail)
	if (!match) return null
	const status = Number(match[1])

	const base = {
		provider: 'openrouter',
		reset_at: resetAt,
		verbatim_output: null,
		...resetStamp,
	} as const
	if (status === 402) {
		return {
			...base,
			reason_code: 'insufficient_credits',
			human_message: 'OpenRouter: insufficient credits',
			http_status: 402,
		}
	}
	if (status === 429) {
		return {
			...base,
			reason_code: 'rate_limit_error',
			human_message: 'OpenRouter rate limit reached',
			http_status: 429,
		}
	}
	return null
}

const MAX_LINES_SCANNED_FOR_RESULT = 200

/**
 * The last top-level stream-json `result` envelope in the tail, or null when
 * the run never wrote one (cut off mid-work, or a runtime without stream-json).
 */
function findFinalResult(tail: string): StreamJsonResult | null {
	const lines = tail.split('\n')
	const stop = Math.max(0, lines.length - MAX_LINES_SCANNED_FOR_RESULT)
	for (let i = lines.length - 1; i >= stop; i--) {
		const result = parseResultLine(lines[i] ?? '')
		if (result) return result
	}
	return null
}

/**
 * The failure reason for a final result text that opens with a CLI banner (the
 * way the CLI prints a real stop), or null. A banner further into the text does
 * not count: that is something the agent read, not a stop.
 */
export function classifyBannerResult(text: string): SessionResultFailureReason | null {
	const opening = text.trimStart()
	return CLI_BANNERS.some((banner) => opening.startsWith(banner.match))
		? classifyCreditExhaustion(opening, { includeAmbiguousSignals: false })
		: null
}

/**
 * Classifies a finished session's exit. Both completion paths (the local
 * handleCompletion and the remote markRemoteSessionComplete) call this, so the
 * two cannot drift apart.
 *
 * A run that exited 0 with a final `result` that is not an error finished its
 * job. Limit text elsewhere in its output is something it read (the stalled-work
 * watchdog quotes other sessions' limit messages), not a stop, so only the
 * result text is consulted, and only when it opens with a CLI banner — which is
 * how the CLI prints a real stop. A banner mid-text does not count. Every other
 * exit (non-zero, an error result, or no result at all) is classified on the
 * whole tail exactly as before.
 */
export function classifySessionExit(
	tail: string,
	exitCode: number,
	opts: { deviceRoute?: boolean } = {},
): SessionResultFailureReason | null {
	// The laptop route's own stops (device unreachable, repeated call) come first: the proxy ends
	// the session itself and puts a marker in the error text, so no limit banner can be the cause.
	// Only for a session that ran on the laptop route: any other session may have read the marker
	// as plain text (a document, a test) and must not be classified by it.
	const deviceFailure = opts.deviceRoute && exitCode !== 0 ? classifyDeviceFailure(tail) : null
	if (deviceFailure) return deviceFailure
	if (exitCode === 0) {
		const result = findFinalResult(tail)
		if (result && !result.isError) return classifyBannerResult(result.text)
	}
	return (
		(exitCode !== 0 ? classifyClaudeAuthFailure(tail) : null) ??
		classifyCreditExhaustion(tail, { includeAmbiguousSignals: exitCode !== 0 })
	)
}

/**
 * What the Claude Code CLI writes as the final result when the model API
 * answered 401 and the CLI could not renew its login ("Failed to authenticate:
 * OAuth session expired and could not be refreshed"). It is not one of
 * CLI_BANNERS on purpose: classifying it would feed the failover path, which
 * must not move a healthy slot over a login that simply expired in a container.
 */
const CLI_AUTH_DEATH_PREFIX = 'Failed to authenticate'

/** True when a session's final error text is the CLI giving up on a 401. */
export function isClaudeAuthDeathText(text: string): boolean {
	return text.trimStart().startsWith(CLI_AUTH_DEATH_PREFIX)
}

/**
 * True when the tail's final stream-json result is an error that opens with the
 * CLI's authentication failure. Only the final result is read, so the same
 * words in a tool's output (an agent reading these logs) do not count.
 */
export function endsInClaudeAuthDeath(tail: string): boolean {
	const result = findFinalResult(tail)
	return result?.isError === true && isClaudeAuthDeathText(result.text)
}

const CLI_AUTH_FAILURES: ReadonlyArray<{
	prefix: string
	reasonCode: FailureReasonCode
	humanMessage: string
}> = [
	{
		prefix: 'Failed to authenticate: OAuth session expired and could not be refreshed',
		reasonCode: 'oauth_expired',
		humanMessage:
			'Claude login expired and could not be refreshed — reconnect your Claude subscription',
	},
	{
		prefix: 'Invalid API key',
		reasonCode: 'invalid_api_key',
		humanMessage: 'Claude API key was rejected — reconnect your Claude subscription or API key',
	},
]

/**
 * Names the two final errors the CLI ends on when its credential is dead.
 * Only the final error result is read, so the same words in a tool's output do
 * not count. These codes are left out of the failover list in session-manager.ts
 * and carry no reset time, so the failure is stored with a reason but never
 * moves a slot and never schedules a retry.
 */
export function classifyClaudeAuthFailure(tail: string): SessionResultFailureReason | null {
	const result = findFinalResult(tail)
	if (result?.isError !== true) return null
	return classifyClaudeAuthFailureText(result.text)
}

/**
 * Same rule on a final error text that is already isolated, which is what the
 * helper close-out has (it never sees a stdout tail). The caller must only pass
 * the text of an error result.
 */
export function classifyClaudeAuthFailureText(
	errorText: string,
): SessionResultFailureReason | null {
	const text = errorText.trimStart()
	const failure = CLI_AUTH_FAILURES.find((f) => text.startsWith(f.prefix))
	if (!failure) return null
	return {
		provider: 'anthropic',
		reason_code: failure.reasonCode,
		human_message: failure.humanMessage,
		http_status: 401,
		reset_at: null,
		verbatim_output: text.slice(0, 300),
	}
}

const UNCLASSIFIED_LINE_MAX = 300

/**
 * True for a stream-json line that echoes what was sent to the run (the mention
 * prompt), not what the run printed. It differs per run, so saving it would give the
 * same death a new fingerprint every time, and it tells the owner nothing.
 */
function isInputEchoLine(line: string): boolean {
	if (line[0] !== '{') return false
	try {
		const type = (JSON.parse(line) as { type?: unknown } | null)?.type
		return type === 'user' || type === 'input'
	} catch {
		return false
	}
}

/** Key shapes that may sit in a run's last output line; the Sentry scrub only knows the Claude connector tokens. */
const SECRET_LIKE = /\b(?:ank_|sk-ant-|sk-|ghp_|gho_|github_pat_|xox[a-z]-)[A-Za-z0-9_-]{8,}/g

/**
 * The reason saved on a run that exited non-zero when no classifier recognised the output.
 * `verbatim_output` is the last line the run printed (the final result text when the tail
 * has one), scrubbed and cut, never the run's own input message, so a new banner can be read without opening the log. It is
 * a different code from the Claude limit codes on purpose: it is never retried, because a
 * blind retry of a death nobody can name burns a start and can make a shared sign-in
 * problem worse.
 */
export function classifyUnclassifiedExit(tail: string): SessionResultFailureReason {
	const final = findFinalResult(tail)
	const source =
		final?.text.trim() ||
		tail
			.split('\n')
			.map((l) => l.trim())
			.filter((l) => l && !isInputEchoLine(l))
			.pop() ||
		''
	const line = scrubString(source.replace(SECRET_LIKE, '[redacted]')).slice(
		0,
		UNCLASSIFIED_LINE_MAX,
	)
	return {
		provider: 'unknown',
		reason_code: 'unclassified',
		human_message: 'The session ended with an error nothing recognised',
		http_status: null,
		reset_at: null,
		verbatim_output: line || null,
	}
}

/**
 * Groups unclassified deaths by what they said: digits and ids are blanked, so two
 * runs that died on the same line (different run numbers, ids or times) share one key
 * and reach the owner as one card.
 */
export function unclassifiedFingerprint(verbatimOutput: string | null): string {
	const normalised = (verbatimOutput ?? '')
		.toLowerCase()
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '#')
		.replace(/\d+/g, '#')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 120)
	return createHash('sha1').update(normalised).digest('hex').slice(0, 12)
}
