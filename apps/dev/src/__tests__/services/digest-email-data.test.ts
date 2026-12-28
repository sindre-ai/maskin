import { describe, expect, it } from 'vitest'
import {
	answerIdOf,
	answersFor,
	plainToolName,
	summariseMentions,
} from '../../services/digest-email-data'

describe('answerIdOf', () => {
	it('slugs a label the way the web card does', () => {
		expect(answerIdOf('7-day window')).toBe('7_day_window')
		expect(answerIdOf('Send all 9')).toBe('send_all_9')
		expect(answerIdOf('!!!')).toBe('option')
	})
})

describe('answersFor', () => {
	it('takes 1 to 3 options that are each 4 words or fewer', () => {
		expect(answersFor([{ label: 'Yes, paid' }, { label: 'Not paid' }])).toEqual([
			{ id: 'yes_paid', label: 'Yes, paid' },
			{ id: 'not_paid', label: 'Not paid' },
		])
		expect(answersFor([{ label: 'One two three four' }])).toHaveLength(1)
	})

	it('falls back to nothing (a plain Review) when there are none, too many, or one is too long', () => {
		expect(answersFor(undefined)).toEqual([])
		expect(answersFor([])).toEqual([])
		expect(answersFor([{ label: 'a' }, { label: 'b' }, { label: 'c' }, { label: 'd' }])).toEqual([])
		expect(answersFor([{ label: 'Yes' }, { label: 'One two three four five' }])).toEqual([])
	})
})

describe('plainToolName', () => {
	it('turns a tool name into plain words, never the raw name', () => {
		expect(plainToolName('google-calendar__update_event')).toBe('calendar changes')
		expect(plainToolName('google-calendar__create_event')).toBe('calendar new items')
		expect(plainToolName('gmail__delete_thread')).toBe('email removals')
		expect(plainToolName('slack__ping')).toBe('Slack requests')
		expect(plainToolName('odd_tool__thing')).toBe('tool requests')
		expect(plainToolName('whatever')).toBe('tool requests')
	})
})

describe('summariseMentions', () => {
	const at = new Date('2026-12-24T07:06:10Z')
	const row = (over: Record<string, unknown> = {}) => ({
		workspaceId: 'w',
		sourceKey: 'agent-1',
		title: 'Approve google-calendar__update_event',
		at,
		...over,
	})

	it('counts identical rows (same sender, text and minute) once', () => {
		const m = summariseMentions([
			row(),
			row({ at: new Date('2026-12-24T07:06:50Z') }),
			row({ at: new Date('2026-12-24T07:07:10Z') }),
		])
		expect(m?.approvals).toEqual([{ what: 'calendar changes', count: 2 }])
	})

	it('keeps rows from different senders or with different text apart', () => {
		const m = summariseMentions([
			row({ title: 'Reply to Jacob' }),
			row({ title: 'Reply to Jacob', sourceKey: 'agent-2' }),
			row({ title: 'Reply to KL' }),
		])
		expect(m).toEqual({ approvals: [], other: 3 })
	})

	it('is null when there is nothing to say', () => {
		expect(summariseMentions([])).toBeNull()
	})
})
