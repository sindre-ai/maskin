import { rungSentence, rungStandingLine } from '@mandat/api'
import { describe, expect, it } from 'vitest'

describe('rungSentence', () => {
	it('says Off as a stop that takes effect now', () => {
		expect(rungSentence({ agent: 'Sam', verb: 'send email', rung: 'off' })).toBe(
			'Sam will no longer send email. Takes effect now.',
		)
	})

	it('says Ask as prepare and wait for a yes', () => {
		expect(rungSentence({ agent: 'Sam', verb: 'send email', rung: 'ask' })).toBe(
			'Sam will prepare to send email and wait for your yes each time.',
		)
	})

	it('names the cancel window at Check then do', () => {
		expect(rungSentence({ agent: 'Sam', verb: 'send email', rung: 'check_then_do' })).toBe(
			'Sam will now send email after a check, with 15 minutes for you to cancel.',
		)
	})

	it('adds the floors line and the daily limit when they apply', () => {
		expect(
			rungSentence({
				agent: 'Sam',
				verb: 'post on LinkedIn',
				rung: 'do_and_tell',
				floorsAsk: true,
				perDay: 5,
			}),
		).toBe(
			'Sam will now post on LinkedIn without asking, and list it in your daily summary. Floors still ask you. Up to 5 a day.',
		)
	})

	it('says Do with no note', () => {
		expect(rungSentence({ agent: 'Sam', verb: 'edit objects', rung: 'do' })).toBe(
			'Sam will now edit objects without asking and without a note.',
		)
	})
})

describe('rungStandingLine', () => {
	it('names the thing, the rung and the agent', () => {
		expect(rungStandingLine({ thing: 'Email', agent: 'Sam', rung: 'ask' })).toBe(
			'Email is on Ask for Sam.',
		)
	})
})
