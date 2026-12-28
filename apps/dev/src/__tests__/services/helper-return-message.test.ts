import { buildReturnMessage } from '../../services/helper-return'

const base = {
	kind: 'completed' as const,
	helperName: 'Gig Scout',
	sessionId: '11111111-1111-4111-8111-111111111111',
	agentUrl: 'http://localhost/agent',
	reason: null,
	finalMessage: { text: '> I would search Jobindex first.', truncated: false },
}

describe('buildReturnMessage', () => {
	it('says a start that never happened could not be started, not that a usage limit was hit', () => {
		const text = buildReturnMessage({
			...base,
			kind: 'failed',
			retryAt: new Date('2026-12-26T23:12:00Z'),
			failureCode: 'dispatch_failed',
		})
		expect(text).toContain('could not be started')
		expect(text).toContain('2026-12-26 23:12 UTC')
		expect(text).not.toContain('usage limit')
	})

	it('still names the usage limit when a retry follows one', () => {
		const text = buildReturnMessage({
			...base,
			kind: 'failed',
			retryAt: new Date('2026-12-26T23:12:00Z'),
			failureCode: 'usage_limit',
		})
		expect(text).toContain('usage limit')
	})

	it('says the final message is the complete result, so the sender does not go reading logs', () => {
		const text = buildReturnMessage(base)
		expect(text).toContain('complete result')
		expect(text).toContain('no need to read its session or logs')
		expect(text).toContain('I would search Jobindex first.')
	})

	it('says when the quoted session ended', () => {
		const text = buildReturnMessage({ ...base, endedAt: new Date('2026-12-15T03:07:42Z') })
		expect(text).toContain('It ended at 2026-12-15 03:07 UTC.')
		expect(text).toContain('complete result')
	})

	describe('when a newer session of the same agent has run since', () => {
		const newerRun = {
			id: '22222222-2222-4222-8222-222222222222',
			startedAt: new Date('2026-12-15T02:30:00Z'),
			status: 'completed',
		}
		const stale = { ...base, endedAt: new Date('2026-12-15T03:07:00Z'), newerRun }

		it('says the quote may be out of date and names the newer session', () => {
			const text = buildReturnMessage(stale)
			expect(text).toContain('finished this run at 2026-12-15 03:07 UTC, but it may be out of date')
			expect(text).toContain(`session id ${newerRun.id}, started at 2026-12-15 02:30 UTC`)
			expect(text).toContain('status completed')
			expect(text).toContain("Read the newer session's result")
			expect(text).toContain('I would search Jobindex first.')
		})

		it('does not call the older run the complete result', () => {
			const text = buildReturnMessage(stale)
			expect(text).not.toContain('complete result')
			expect(text).not.toContain('no need to read its session')
			expect(text).not.toContain('`')
		})

		it('still says the text was cut when it was', () => {
			const text = buildReturnMessage({
				...stale,
				finalMessage: { text: '> most of it', truncated: true, omitted: 10 },
			})
			expect(text).toContain('may be out of date')
			expect(text).toContain('also cut off')
		})
	})

	it('tells the sender what the person was asked and what they answered', () => {
		const text = buildReturnMessage({
			...base,
			exchange: [{ question: 'Which job board should I try first?', answer: 'Jobindex' }],
		})
		expect(text).toContain('Which job board should I try first? -> Jobindex')
		expect(text).toContain('this happened in your chat')
	})

	it('says so when a question has no recorded answer', () => {
		const text = buildReturnMessage({
			...base,
			exchange: [{ question: 'Which job board?', answer: null }],
		})
		expect(text).toContain('Which job board? -> no answer was recorded')
	})

	it('adds nothing about questions when none were asked', () => {
		expect(buildReturnMessage({ ...base, exchange: [] })).not.toContain('asked the person')
	})

	describe('a helper that hit its usage limit', () => {
		const limited = {
			...base,
			kind: 'failed' as const,
			finalMessage: null,
			reason: 'Claude session limit reached',
		}

		it('says it starts again by itself, so the sender does not hand the work over again', () => {
			const text = buildReturnMessage({ ...limited, retryAt: new Date('2026-10-22T12:00:00Z') })
			expect(text).toContain('has not done the work yet')
			expect(text).toContain('starts again by itself at 2026-10-22 12:00 UTC')
			expect(text).toContain('Do not hand the work to it again')
			expect(text).not.toContain('tends to fail the same way')
		})

		it('keeps the plain error wording when no rerun is scheduled', () => {
			const text = buildReturnMessage({ ...limited, retryAt: null })
			expect(text).toContain('stopped with an error')
			expect(text).toContain('tends to fail the same way')
		})
	})
})
