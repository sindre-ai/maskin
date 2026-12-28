import { ruleSentence, rungSentence, rungStandingLine } from '@mandat/api'
import { describe, expect, it } from 'vitest'

describe('rungSentence', () => {
	it('says Off as a stop that takes effect now', () => {
		expect(
			rungSentence({ agent: 'Sam', verb: 'send email', kindLabel: 'Email', rung: 'off' }),
		).toBe('Sam will no longer send email. Takes effect now.')
	})

	it('says Ask, Check then do and Do and tell with the Who may sheet function', () => {
		for (const tier of ['ask', 'check_then_do', 'do_and_tell'] as const) {
			expect(
				rungSentence({ agent: 'Sam', verb: 'send email', kindLabel: 'Email', rung: tier }),
			).toBe(
				ruleSentence({
					agentName: 'Sam',
					kindLabel: 'Email',
					tier,
					audience: null,
					initiator: null,
				}),
			)
		}
	})

	it('carries the daily limit into the sheet sentence', () => {
		expect(
			rungSentence({
				agent: 'Sam',
				verb: 'post on LinkedIn',
				kindLabel: 'LinkedIn post',
				rung: 'do_and_tell',
				perDay: 5,
			}),
		).toBe('Sam does it and tells a person afterwards on LinkedIn post, up to 5 a day.')
	})

	it('says Do with no note', () => {
		expect(
			rungSentence({ agent: 'Sam', verb: 'edit objects', kindLabel: 'Objects', rung: 'do' }),
		).toBe('Sam will now edit objects without asking and without a note.')
	})
})

describe('rungStandingLine', () => {
	it('names the thing, the rung and the agent', () => {
		expect(rungStandingLine({ thing: 'Email', agent: 'Sam', rung: 'ask' })).toBe(
			'Email is on Ask for Sam.',
		)
	})
})
