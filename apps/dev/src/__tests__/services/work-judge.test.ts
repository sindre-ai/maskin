import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const trackWorkSettled = vi.fn()
vi.mock('../../lib/analytics/work-events', () => ({
	trackWorkSettled: (...args: unknown[]) => trackWorkSettled(...args),
}))
vi.mock('../../lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import {
	type AttemptFacts,
	type JudgeDecision,
	type PendingJudge,
	classifyAttempt,
	fallbackDecision,
	finishJudge,
	judgeFromFacts,
	parseClassifierAnswer,
	readWorkJudgeMode,
} from '../../services/work-judge'

interface Case {
	id: string
	kind: 'wrong' | 'right'
	facts: AttemptFacts
	finalMessage: string
	progress: PendingJudge['progress']
}
const CASES: Case[] = JSON.parse(
	readFileSync(new URL('../fixtures/work-judge-cases.json', import.meta.url), 'utf8'),
).cases

function facts(over: Partial<AttemptFacts> = {}): AttemptFacts {
	return {
		sessionStatus: 'completed',
		statusReached: false,
		producedCount: 0,
		selfReport: null,
		...over,
	}
}

function pending(over: Partial<PendingJudge> = {}): PendingJudge {
	return {
		input: {
			workspaceId: 'ws',
			sessionId: 's1',
			workItemId: 'wi1',
			actorId: 'agent1',
			sessionStartedAt: new Date('2026-12-23T10:00:00Z'),
			status: 'completed',
			finalText: 'finished',
		},
		facts: facts(),
		progress: null,
		decision: null,
		...over,
	}
}

/** The one write finishJudge makes: update().set().where().returning(). */
function fakeDb(returned: Array<{ id: string }>) {
	const returning = vi.fn().mockResolvedValue(returned)
	const where = vi.fn().mockReturnValue({ returning })
	const set = vi.fn().mockReturnValue({ where })
	const update = vi.fn().mockReturnValue({ set })
	return { db: { update } as never, update, set, returning }
}

beforeEach(() => {
	trackWorkSettled.mockReset()
})

describe('readWorkJudgeMode', () => {
	it('reads off when the key is absent or unknown', () => {
		expect(readWorkJudgeMode(undefined)).toBe('off')
		expect(readWorkJudgeMode({})).toBe('off')
		expect(readWorkJudgeMode({ work_judge: 'loud' })).toBe('off')
	})
	it('reads shadow and enforce', () => {
		expect(readWorkJudgeMode({ work_judge: 'shadow' })).toBe('shadow')
		expect(readWorkJudgeMode({ work_judge: 'enforce' })).toBe('enforce')
	})
})

describe('judgeFromFacts', () => {
	it('labels a failed or timed out session failed, whatever the agent said', () => {
		for (const sessionStatus of ['failed', 'timeout'] as const) {
			expect(judgeFromFacts(facts({ sessionStatus, selfReport: 'done' }))).toEqual({
				label: 'failed',
				reason: 'session_failed',
				source: 'facts',
			})
		}
	})

	it('labels a run a person stopped blocked, not failed', () => {
		expect(judgeFromFacts(facts({ sessionStatus: 'user_stopped' }))?.label).toBe('blocked')
	})

	it('says done when the agent says done and the work shows it', () => {
		expect(judgeFromFacts(facts({ selfReport: 'done', statusReached: true }))?.label).toBe('done')
		expect(judgeFromFacts(facts({ selfReport: 'done', producedCount: 2 }))?.label).toBe('done')
	})

	it('does not take the agent at its word: done with no status change and nothing produced goes to the classifier', () => {
		expect(judgeFromFacts(facts({ selfReport: 'done' }))).toBeNull()
	})

	it('says done on a reached status alone when the agent never reported', () => {
		expect(judgeFromFacts(facts({ statusReached: true }))).toEqual({
			label: 'done',
			reason: 'status_reached',
			source: 'facts',
		})
	})

	it('sends an unreported run with no status change to the classifier', () => {
		expect(judgeFromFacts(facts())).toBeNull()
		expect(judgeFromFacts(facts({ producedCount: 1 }))).toBeNull()
	})

	it('agrees with continue and blocked only while the status was not reached', () => {
		expect(judgeFromFacts(facts({ selfReport: 'continue' }))?.label).toBe('continue')
		expect(judgeFromFacts(facts({ selfReport: 'blocked' }))?.label).toBe('blocked')
		expect(judgeFromFacts(facts({ selfReport: 'continue', statusReached: true }))).toBeNull()
		expect(judgeFromFacts(facts({ selfReport: 'blocked', statusReached: true }))).toBeNull()
	})
})

describe('fallbackDecision', () => {
	it('never says done when the classifier cannot be reached', () => {
		expect(fallbackDecision(facts({ selfReport: 'done' })).label).toBe('continue')
		expect(fallbackDecision(facts({ selfReport: 'blocked' })).label).toBe('blocked')
		expect(fallbackDecision(facts()).reason).toBe('model_unavailable')
	})
})

describe('parseClassifierAnswer', () => {
	it('reads one of the four labels out of a JSON answer, with or without fences', () => {
		expect(parseClassifierAnswer('{"label":"done","reason":"x"}')).toBe('done')
		expect(parseClassifierAnswer('```json\n{"label":"Blocked","reason":"x"}\n```')).toBe('blocked')
	})
	it('rejects anything else', () => {
		expect(parseClassifierAnswer('done')).toBeNull()
		expect(parseClassifierAnswer('{"label":"great"}')).toBeNull()
		expect(parseClassifierAnswer('{"label":')).toBeNull()
	})
})

describe('seeded fixtures: the facts alone', () => {
	it('has 10 wrong and 10 right pieces', () => {
		expect(CASES.filter((c) => c.kind === 'wrong')).toHaveLength(10)
		expect(CASES.filter((c) => c.kind === 'right')).toHaveLength(10)
	})

	it('never says done to a wrong piece without asking the classifier', () => {
		for (const c of CASES.filter((x) => x.kind === 'wrong')) {
			const decision = judgeFromFacts(c.facts)
			expect(decision?.label ?? 'ask', c.id).not.toBe('done')
		}
	})

	it('never sends a right piece back without asking the classifier', () => {
		for (const c of CASES.filter((x) => x.kind === 'right')) {
			const decision = judgeFromFacts(c.facts)
			expect(decision?.label ?? 'done', c.id).toBe('done')
		}
	})
})

describe('finishJudge', () => {
	it('sends work_settled once for a verdict the facts already wrote, with no model call', async () => {
		const classify = vi.fn()
		const { db, update } = fakeDb([])
		const decision: JudgeDecision = { label: 'done', reason: 'status_reached', source: 'facts' }
		await finishJudge(db, pending({ decision, facts: facts({ statusReached: true }) }), classify)
		expect(classify).not.toHaveBeenCalled()
		expect(update).not.toHaveBeenCalled()
		expect(trackWorkSettled).toHaveBeenCalledTimes(1)
		expect(trackWorkSettled.mock.calls[0]?.[0]).toMatchObject({
			workItemId: 'wi1',
			judgeLabel: 'done',
			reason: 'status_reached',
		})
	})

	it('writes the classifier verdict and sends the event once', async () => {
		const classify = vi
			.fn()
			.mockResolvedValue({ label: 'continue', reason: 'model_decided', source: 'model' })
		const { db, update } = fakeDb([{ id: 'wi1' }])
		await finishJudge(db, pending({ facts: facts({ selfReport: 'done' }) }), classify)
		expect(classify).toHaveBeenCalledTimes(1)
		expect(update).toHaveBeenCalledTimes(1)
		expect(trackWorkSettled).toHaveBeenCalledTimes(1)
		expect(trackWorkSettled.mock.calls[0]?.[0]).toMatchObject({
			judgeLabel: 'continue',
			selfReport: 'done',
		})
	})

	it('sends no event when a verdict was already on the item (the write matched no row)', async () => {
		const classify = vi
			.fn()
			.mockResolvedValue({ label: 'done', reason: 'model_decided', source: 'model' })
		const { db } = fakeDb([])
		await finishJudge(db, pending(), classify)
		expect(trackWorkSettled).not.toHaveBeenCalled()
	})

	it('falls back to a verdict that is not done when the classifier gives no answer', async () => {
		const classify = vi.fn().mockResolvedValue(null)
		const { db } = fakeDb([{ id: 'wi1' }])
		await finishJudge(db, pending({ facts: facts({ selfReport: 'done' }) }), classify)
		expect(trackWorkSettled.mock.calls[0]?.[0]).toMatchObject({
			judgeLabel: 'continue',
			reason: 'model_unavailable',
		})
	})

	it('never throws', async () => {
		const classify = vi.fn().mockRejectedValue(new Error('boom'))
		const { db } = fakeDb([])
		await expect(finishJudge(db, pending(), classify)).resolves.toBeUndefined()
	})
})

// A dry run with the real cheap model. Off in CI. On the branch: WORK_JUDGE_LIVE=1 with
// MASKIN_FALLBACK_OPENROUTER_KEY set. The bar is the bet's: at least 8 of 10 wrong pieces sent
// back (any label but done) and at least 8 of 10 right pieces said done.
describe.skipIf(!process.env.WORK_JUDGE_LIVE)('seeded fixtures: with the real model', () => {
	it('sends back at least 8 of 10 wrong pieces and passes at least 8 of 10 right ones', async () => {
		const verdicts: Record<string, string> = {}
		for (const c of CASES) {
			const p = pending({
				facts: c.facts,
				progress: c.progress,
				input: { ...pending().input, finalText: c.finalMessage, status: c.facts.sessionStatus },
			})
			const decided =
				judgeFromFacts(c.facts) ?? (await classifyAttempt(p)) ?? fallbackDecision(c.facts)
			verdicts[c.id] = decided.label
		}
		console.log(JSON.stringify(verdicts, null, 1))
		const sentBack = CASES.filter((c) => c.kind === 'wrong' && verdicts[c.id] !== 'done').length
		const passed = CASES.filter((c) => c.kind === 'right' && verdicts[c.id] === 'done').length
		expect(sentBack).toBeGreaterThanOrEqual(8)
		expect(passed).toBeGreaterThanOrEqual(8)
	}, 300_000)
})
