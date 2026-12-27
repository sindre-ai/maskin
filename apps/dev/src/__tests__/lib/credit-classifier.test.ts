import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	classifyBannerResult,
	classifyCreditExhaustion,
	classifySessionExit,
	classifyUnclassifiedExit,
	endsInClaudeAuthDeath,
	isClaudeAuthDeathText,
	isCreditBalanceLowText,
	unclassifiedFingerprint,
} from '../../lib/credit-classifier'

describe('classifyCreditExhaustion', () => {
	describe('Claude Code CLI banner strings', () => {
		it('classifies session limit banner', () => {
			const result = classifyCreditExhaustion(
				"Some output\nYou've hit your session limit\nYour limit resets soon",
			)
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'session_limit',
				http_status: null,
				verbatim_output: "You've hit your session limit",
			})
		})

		it('classifies weekly limit banner', () => {
			const result = classifyCreditExhaustion("You've hit your weekly limit")
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'weekly_limit',
				verbatim_output: "You've hit your weekly limit",
			})
		})

		it('classifies generic limit banner from rate_limit_event exits', () => {
			const result = classifyCreditExhaustion(
				'{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour"}}\nYou\'ve hit your limit · resets 3:20pm (UTC)',
			)
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'session_limit',
				verbatim_output: "You've hit your limit",
			})
		})

		it('classifies Opus limit banner', () => {
			const result = classifyCreditExhaustion("You've hit your Opus limit")
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'opus_limit',
				verbatim_output: "You've hit your Opus limit",
			})
		})

		it('classifies server rate limit banner', () => {
			const result = classifyCreditExhaustion('Server is temporarily limiting requests')
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'server_rate_limit',
				verbatim_output: 'Server is temporarily limiting requests',
			})
		})

		it('classifies request rejected 429 banner', () => {
			const result = classifyCreditExhaustion('Request rejected (429)')
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'request_rejected_429',
				verbatim_output: 'Request rejected (429)',
			})
		})

		it('classifies credit balance low banner', () => {
			const result = classifyCreditExhaustion('Credit balance is too low')
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'credit_balance_low',
				verbatim_output: 'Credit balance is too low',
			})
		})

		it('classifies OAuth-revoked banner from real Anthropic 401 output', () => {
			// Exact result-line the Claude Code CLI wrote when Anthropic
			// returned 401 authentication_error with body
			// `"OAuth access token has been revoked."` on a rotated Max token
			// (observed live 2026-09-10). The runtime failover reason mapping
			// in session-manager.ts::claudeRuntimeFailoverReason routes this
			// through the same maybeRetryClaudeOAuthOnNextSlot path as the
			// spent-subscription banners.
			const result = classifyCreditExhaustion(
				'{"type":"result","subtype":"success","is_error":true,"api_error_status":401,"result":"Failed to authenticate. API Error: 401 {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"authentication_error\\",\\"message\\":\\"OAuth access token has been revoked.\\"}}"}',
			)
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'oauth_revoked',
				http_status: null,
				verbatim_output: 'OAuth access token has been revoked',
			})
		})

		it('classifies OAuth-revoked banner under the strict exit-0 gate too', () => {
			// A revoked-mid-turn interactive session exits cleanly (is_error:true
			// but subtype:success), so the exit-0 path must still trip on the
			// literal CLI banner — it's high-confidence, not one of the bare
			// substrings the ambiguous gate exists to suppress.
			const result = classifyCreditExhaustion('OAuth access token has been revoked', {
				includeAmbiguousSignals: false,
			})
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'oauth_revoked',
			})
		})

		it('classifies not logged in banner', () => {
			const result = classifyCreditExhaustion(
				'Not logged in · Please run /login\nSession failed with exit code 1',
			)
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'not_logged_in',
				http_status: null,
				verbatim_output: 'Not logged in',
			})
		})

		it('banner match sets reset_at to null', () => {
			const result = classifyCreditExhaustion("You've hit your session limit")
			expect(result?.reset_at).toBeNull()
		})
	})

	describe('Anthropic HTTP error type strings', () => {
		it('classifies billing_error as credit exhaustion', () => {
			const tail = JSON.stringify({
				type: 'error',
				error: {
					type: 'error',
					error: { type: 'billing_error', message: 'Your account has run out of credits' },
				},
			})
			const result = classifyCreditExhaustion(tail)
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'billing_error',
				http_status: 402,
			})
		})

		it('classifies Max plan 402 with try-again body as max_plan_rate_limit', () => {
			const tail = 'billing_error — usage/rate limit exceeded, try again later'
			const result = classifyCreditExhaustion(tail)
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'max_plan_rate_limit',
				http_status: 402,
			})
		})

		it('classifies Max plan 402 with usage/rate limit body', () => {
			const tail = 'billing_error: usage/rate limit'
			const result = classifyCreditExhaustion(tail)
			expect(result).toMatchObject({
				reason_code: 'max_plan_rate_limit',
			})
		})

		it('classifies rate_limit_error as 429', () => {
			const tail = JSON.stringify({
				type: 'error',
				error: {
					type: 'error',
					error: { type: 'rate_limit_error', message: 'Rate limit exceeded' },
				},
			})
			const result = classifyCreditExhaustion(tail)
			expect(result).toMatchObject({
				provider: 'anthropic',
				reason_code: 'rate_limit_error',
				http_status: 429,
			})
		})
	})

	describe('OpenRouter', () => {
		it('classifies OpenRouter insufficient credits', () => {
			const tail = 'OpenRouter error 402: insufficient credits'
			const result = classifyCreditExhaustion(tail)
			expect(result).toMatchObject({
				provider: 'openrouter',
				reason_code: 'insufficient_credits',
				http_status: 402,
			})
		})
	})

	describe('null path', () => {
		it('returns null for a clean exit tail', () => {
			expect(classifyCreditExhaustion('Task completed successfully')).toBeNull()
		})

		it('returns null for empty string', () => {
			expect(classifyCreditExhaustion('')).toBeNull()
		})

		it('returns null for generic error output', () => {
			expect(classifyCreditExhaustion('Error: ENOENT: no such file or directory')).toBeNull()
		})

		it('returns null for container OOM kill', () => {
			expect(classifyCreditExhaustion('Killed\nProcess exited with code 137')).toBeNull()
		})
	})

	describe('false-positive risk (known behavior)', () => {
		it('triggers billing_error classification on unrelated tool output containing the substring', () => {
			// An agent session echoing an API error envelope in its stdout will false-positive.
			// This is a known trade-off; see the comment in credit-classifier.ts.
			const tail = 'Tool result: {"error":"billing_error: connection refused"}'
			const result = classifyCreditExhaustion(tail)
			expect(result?.reason_code).toBe('billing_error')
		})

		it('triggers rate_limit_error classification on unrelated tool output containing the substring', () => {
			// Same risk applies to rate_limit_error.
			const tail = 'Caught upstream rate_limit_error from external service'
			const result = classifyCreditExhaustion(tail)
			expect(result?.reason_code).toBe('rate_limit_error')
		})
	})

	describe('banner takes priority over HTTP strings', () => {
		it('returns banner match when both signals present', () => {
			const tail = "You've hit your session limit\nbilling_error"
			const result = classifyCreditExhaustion(tail)
			expect(result?.reason_code).toBe('session_limit')
		})
	})
})

describe('classifyCreditExhaustion — OpenRouter error envelopes', () => {
	// Before these, the only OpenRouter failure we recognised was the literal
	// string "insufficient credits"; a rate-limited session classified as null,
	// so nothing was recorded and nothing could fail over on it.
	it('classifies a 402 envelope as insufficient credits', () => {
		const tail =
			'POST https://openrouter.ai/api/v1/chat/completions\n{"error":{"code":402,"message":"Prompt tokens limit exceeded"}}'

		expect(classifyCreditExhaustion(tail)).toMatchObject({
			provider: 'openrouter',
			reason_code: 'insufficient_credits',
			http_status: 402,
		})
	})

	it('classifies a 429 envelope as a rate limit', () => {
		const tail =
			'POST https://openrouter.ai/api/v1/chat/completions\n{"error":{"code":429,"message":"Rate limit exceeded"}}'

		expect(classifyCreditExhaustion(tail)).toMatchObject({
			provider: 'openrouter',
			reason_code: 'rate_limit_error',
			http_status: 429,
		})
	})

	it('ignores an error envelope from some other service', () => {
		// The tail is a whole session's stdout and routinely carries other
		// APIs' error bodies — the OpenRouter host is what makes it ours.
		const tail = '{"error":{"code":429,"message":"Rate limit exceeded"}} from api.example.com'

		expect(classifyCreditExhaustion(tail)).toBeNull()
	})

	it('leaves an unmapped OpenRouter status unclassified', () => {
		const tail = 'https://openrouter.ai/api\n{"error":{"code":418,"message":"teapot"}}'

		expect(classifyCreditExhaustion(tail)).toBeNull()
	})

	it('does not classify an OpenRouter envelope when ambiguous signals are off', () => {
		const tail = 'https://openrouter.ai/api\n{"error":{"code":402,"message":"no credits"}}'

		expect(classifyCreditExhaustion(tail, { includeAmbiguousSignals: false })).toBeNull()
	})
})

describe('classifySessionExit', () => {
	const resultLine = (text: string, isError = false) =>
		JSON.stringify({
			type: 'result',
			subtype: isError ? 'error_during_execution' : 'success',
			is_error: isError,
			result: text,
		})
	// What a stalled-work watchdog run reads from other sessions' logs.
	const quotedLimitOutput =
		'{"type":"user","message":{"content":[{"type":"tool_result","content":"Claude session limit reached\\nYou\'ve hit your session limit · resets 3:20pm (UTC)"}]}}'

	it('completes a clean exit whose final result is not an error, even with limit text earlier in the output', () => {
		const tail = `${quotedLimitOutput}\n${resultLine('Swept 12 sessions, 2 stalled.')}\n`

		expect(classifySessionExit(tail, 0)).toBeNull()
	})

	it('ignores a limit banner quoted in the middle of a clean result text', () => {
		const tail = `${resultLine("Session X failed: You've hit your session limit. Retried.")}\n`

		expect(classifySessionExit(tail, 0)).toBeNull()
	})

	it('still classifies a clean exit whose result text opens with the banner', () => {
		const tail = `${resultLine("You've hit your session limit · resets 3:20pm (UTC)")}\n`

		expect(classifySessionExit(tail, 0)).toMatchObject({
			reason_code: 'session_limit',
			verbatim_output: "You've hit your session limit",
		})
	})

	it('still classifies an error result that carries the banner', () => {
		const tail = `${resultLine("You've hit your session limit · resets 3:20pm (UTC)", true)}\n`

		expect(classifySessionExit(tail, 1)).toMatchObject({ reason_code: 'session_limit' })
		expect(classifySessionExit(tail, 0)).toMatchObject({ reason_code: 'session_limit' })
	})

	it('classifies a non-zero exit from limit text in the output, as before', () => {
		const tail = `${quotedLimitOutput}\n${resultLine('Swept 12 sessions.')}\n`

		expect(classifySessionExit(tail, 1)).toMatchObject({ reason_code: 'session_limit' })
	})

	it('leaves a run with no result message unchanged', () => {
		const withBanner = `work in progress\nYou've hit your session limit\n`

		expect(classifySessionExit(withBanner, 0)).toEqual(
			classifyCreditExhaustion(withBanner, { includeAmbiguousSignals: false }),
		)
		expect(classifySessionExit(withBanner, 0)).toMatchObject({ reason_code: 'session_limit' })
		expect(classifySessionExit(withBanner, 1)).toEqual(classifyCreditExhaustion(withBanner))
		// ambiguous signals stay off for a clean exit with no result message
		expect(classifySessionExit('billing_error somewhere\n', 0)).toBeNull()
	})

	it('ignores a sub-agent result when looking for the final result', () => {
		const subAgent = JSON.stringify({
			type: 'result',
			is_error: false,
			result: 'sub-agent done',
			parent_tool_use_id: 'toolu_1',
		})
		const tail = `${quotedLimitOutput}\n${subAgent}\n`

		// Only a sub-agent result: no top-level result, so the whole tail counts.
		expect(classifySessionExit(tail, 0)).toMatchObject({ reason_code: 'session_limit' })
	})
})

describe('classifyCreditExhaustion reset time', () => {
	afterEach(() => vi.useRealTimers())

	const rejectedEvent = (resetsAt: number) =>
		JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt } })

	it('schedules a retry from a Copenhagen banner, which the UTC-only parser dropped', () => {
		vi.useFakeTimers({ now: new Date('2026-10-22T09:07:00Z') })
		const result = classifyCreditExhaustion(
			"You've hit your session limit · resets 2pm (Europe/Copenhagen)",
		)
		expect(result).toMatchObject({
			reason_code: 'session_limit',
			reset_at: '2026-10-22T12:00:00.000Z',
			reset_confidence: 'advisory',
		})
	})

	it('prefers the rate_limit_event epoch over the banner text', () => {
		vi.useFakeTimers({ now: new Date('2026-10-22T09:07:00Z') })
		const result = classifyCreditExhaustion(
			`${rejectedEvent(1792670400)}\nYou've hit your session limit · resets 2pm (Somewhere/Unreadable)`,
		)
		expect(result).toMatchObject({
			reset_at: '2026-10-22T12:00:00.000Z',
			reset_source: 'cli-banner',
			reset_confidence: 'authoritative',
		})
	})
})

describe('Claude auth death', () => {
	const resultLine = (text: string, isError: boolean) =>
		JSON.stringify({ type: 'result', is_error: isError, result: text })
	const DEAD = 'Failed to authenticate: OAuth session expired and could not be refreshed'

	it('recognises the CLI giving up on a 401, with or without the API error detail', () => {
		expect(isClaudeAuthDeathText(DEAD)).toBe(true)
		expect(isClaudeAuthDeathText(`  Failed to authenticate. API Error: 401 {"type":"error"}`)).toBe(
			true,
		)
		expect(isClaudeAuthDeathText('Reviewed the PR, no problems')).toBe(false)
	})

	it('matches when the final result is that error', () => {
		expect(endsInClaudeAuthDeath(`working...\n${resultLine(DEAD, true)}\n`)).toBe(true)
	})

	it('ignores the same words in a tool result or a successful final result', () => {
		const quoted = JSON.stringify({
			type: 'user',
			message: { content: [{ type: 'tool_result', content: DEAD }] },
		})
		expect(endsInClaudeAuthDeath(`${quoted}\n${resultLine('Done', false)}\n`)).toBe(false)
		expect(endsInClaudeAuthDeath(`${resultLine(DEAD, false)}\n`)).toBe(false)
		expect(endsInClaudeAuthDeath('')).toBe(false)
	})

	it('gives an expired login its own auth-class code, with no reset time so it is never retried', () => {
		expect(classifySessionExit(`${resultLine(DEAD, true)}\n`, 1)).toMatchObject({
			provider: 'anthropic',
			reason_code: 'oauth_expired',
			http_status: 401,
			reset_at: null,
		})
	})

	it('gives a rejected API key its own code', () => {
		const tail = `working...\n${resultLine('Invalid API key · Fix external API key', true)}\n`
		expect(classifySessionExit(tail, 1)).toMatchObject({
			provider: 'anthropic',
			reason_code: 'invalid_api_key',
			http_status: 401,
			reset_at: null,
		})
	})

	it('leaves other authentication failures unclassified', () => {
		const other = 'Failed to authenticate. API Error: 401 {"type":"error"}'
		expect(classifySessionExit(`${resultLine(other, true)}\n`, 1)).toBeNull()
	})

	it('ignores the messages in tool output, a successful result, or a clean exit', () => {
		const quoted = JSON.stringify({
			type: 'user',
			message: { content: [{ type: 'tool_result', content: DEAD }] },
		})
		const clean = `${quoted}\n${resultLine('Invalid API key', false)}\n`
		expect(classifySessionExit(clean, 1)).toBeNull()
		expect(classifySessionExit(`${resultLine(DEAD, true)}\n`, 0)).toBeNull()
	})
})

describe('classifyBannerResult', () => {
	it('classifies a result text that opens with a limit banner, keeping the reset time', () => {
		expect(
			classifyBannerResult("You've hit your session limit · resets 2:20pm (Europe/Copenhagen)"),
		).toMatchObject({ reason_code: 'session_limit', provider: 'anthropic' })
	})

	it('ignores a banner quoted further into the text', () => {
		expect(
			classifyBannerResult("Session X failed: You've hit your session limit. Retried."),
		).toBeNull()
	})

	it('ignores text with no banner', () => {
		expect(classifyBannerResult('Found 3 gigs')).toBeNull()
	})
})

describe('isCreditBalanceLowText', () => {
	it('matches the credit error the API and the CLI print', () => {
		expect(isCreditBalanceLowText('Credit balance is too low')).toBe(true)
		expect(
			isCreditBalanceLowText(
				'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}\nCredit balance is too low',
			),
		).toBe(true)
	})

	it('does not match other limit errors', () => {
		expect(isCreditBalanceLowText("You've hit your weekly limit")).toBe(false)
		expect(isCreditBalanceLowText('Request rejected (429)')).toBe(false)
		expect(isCreditBalanceLowText('')).toBe(false)
	})
})

describe('classifyUnclassifiedExit', () => {
	it('saves the last line the run printed as the verbatim output', () => {
		expect(classifyUnclassifiedExit('starting\nworking\nSegmentation fault\n')).toEqual({
			provider: 'unknown',
			reason_code: 'unclassified',
			human_message: 'The session ended with an error nothing recognised',
			http_status: null,
			reset_at: null,
			verbatim_output: 'Segmentation fault',
		})
	})

	it('prefers the final result text over the raw JSON line', () => {
		const tail = `${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Tool exploded' })}\n`
		expect(classifyUnclassifiedExit(tail).verbatim_output).toBe('Tool exploded')
	})

	it('cuts the line to 300 characters and blanks key-shaped strings', () => {
		const long = classifyUnclassifiedExit(`${'x'.repeat(500)}\n`)
		expect(long.verbatim_output).toHaveLength(300)
		const keyed = classifyUnclassifiedExit(
			'auth failed for ank_abcdef1234567890 and ghp_abcdefgh12345678\n',
		)
		expect(keyed.verbatim_output).not.toContain('ank_abcdef')
		expect(keyed.verbatim_output).not.toContain('ghp_abcdefgh')
	})

	it('has no verbatim output for an empty tail', () => {
		expect(classifyUnclassifiedExit('').verbatim_output).toBeNull()
	})

	it('skips a trailing user message line and saves the real line before it', () => {
		const userLine = JSON.stringify({
			type: 'user',
			message: { role: 'user', content: 'Mentioned in a comment: run 42 please' },
		})
		expect(
			classifyUnclassifiedExit(`starting\nSegmentation fault\n${userLine}\n`).verbatim_output,
		).toBe('Segmentation fault')
	})

	it('saves no verbatim output when only input messages are left', () => {
		const userLine = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })
		expect(classifyUnclassifiedExit(`${userLine}\n`).verbatim_output).toBeNull()
	})

	it('gives the same fingerprint to deaths that differ only in the input message', () => {
		const tailFor = (prompt: string) =>
			`Segmentation fault\n${JSON.stringify({ type: 'user', message: { content: prompt } })}\n`
		const a = classifyUnclassifiedExit(tailFor('Mentioned in a comment: alpha')).verbatim_output
		const b = classifyUnclassifiedExit(tailFor('Another prompt entirely')).verbatim_output
		expect(unclassifiedFingerprint(a)).toBe(unclassifiedFingerprint(b))
	})
})

describe('unclassifiedFingerprint', () => {
	it('gives the same key to deaths that differ only in numbers and ids', () => {
		const a = unclassifiedFingerprint(
			'Worker 12 died at 14:03 (run 3f2a9c1e-0000-4000-8000-123456789abc)',
		)
		const b = unclassifiedFingerprint(
			'worker 7 died at 09:45 (run aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb)',
		)
		expect(a).toBe(b)
	})

	it('gives different keys to different lines', () => {
		expect(unclassifiedFingerprint('Segmentation fault')).not.toBe(
			unclassifiedFingerprint('Out of memory'),
		)
	})
})

describe('classifySessionExit on the laptop route', () => {
	const marker =
		'API Error: 400 {"error":{"message":"[maskin-device:device_unreachable] The machine did not answer."}}'

	it('reads the proxy stop marker as device_unreachable, only for a laptop session', () => {
		expect(classifySessionExit(marker, 1, { deviceRoute: true })?.reason_code).toBe(
			'device_unreachable',
		)
		// A session that only read the marker as text is not classified by it.
		expect(classifySessionExit(marker, 1)?.reason_code).not.toBe('device_unreachable')
	})

	it('reads the line agent-run.sh prints, and the repeated-call stop', () => {
		expect(
			classifySessionExit('[maskin-device] stopped=repeated_call', 1, { deviceRoute: true })
				?.reason_code,
		).toBe('device_repeated_call')
	})

	it('leaves a clean exit alone', () => {
		expect(classifySessionExit(marker, 0, { deviceRoute: true })?.reason_code).not.toBe(
			'device_unreachable',
		)
	})
})
