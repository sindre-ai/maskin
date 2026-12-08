import { plainSnippet, rowAge, rowSub, rowTitle, shortAge } from '@/lib/search/row-display'
import { describe, expect, it } from 'vitest'

describe('rowTitle', () => {
	it('reads Untitled for an empty or blank title', () => {
		expect(rowTitle({ title: '' })).toBe('Untitled')
		expect(rowTitle({ title: '   ' })).toBe('Untitled')
	})

	it('keeps a real title as it is', () => {
		expect(rowTitle({ title: 'Hans on pricing' })).toBe('Hans on pricing')
	})
})

describe('rowSub', () => {
	it('turns an automation trigger type into plain words', () => {
		expect(rowSub({ group: 'automations', sub: 'cron' })).toBe('Schedule')
		expect(rowSub({ group: 'automations', sub: 'event' })).toBe('Event')
		expect(rowSub({ group: 'automations', sub: 'reminder' })).toBe('Reminder')
	})

	it('shows an unknown trigger type as it came rather than hiding it', () => {
		expect(rowSub({ group: 'automations', sub: 'webhook' })).toBe('webhook')
	})

	it('leaves the sub line of other groups alone, and returns nothing without one', () => {
		expect(rowSub({ group: 'chats', sub: 'Hans, Magnus' })).toBe('Hans, Magnus')
		expect(rowSub({ group: 'objects', sub: null })).toBeUndefined()
	})

	it('shows the kind and size of a file as the server sent them', () => {
		expect(rowSub({ group: 'files', sub: 'HTML page, 48 KB' })).toBe('HTML page, 48 KB')
	})
})

describe('rowAge', () => {
	it('is a short age, and nothing for a person or a row with no time', () => {
		const at = new Date(Date.now() - 20 * 60_000).toISOString()
		expect(rowAge({ group: 'chats', updatedAt: at })).toBe('20m')
		expect(rowAge({ group: 'people', updatedAt: at })).toBeUndefined()
		expect(rowAge({ group: 'objects', updatedAt: null })).toBeUndefined()
	})

	it('gives a file the age of its last update', () => {
		const at = new Date(Date.now() - 3 * 3_600_000).toISOString()
		expect(rowAge({ group: 'files', updatedAt: at })).toBe('3h')
	})
})

describe('shortAge', () => {
	const ago = (days: number) => new Date(Date.now() - days * 86_400_000 - 60_000)

	it('counts minutes, hours and days, then weeks, then a date', () => {
		expect(shortAge(new Date(Date.now() - 3 * 3_600_000))).toBe('3h')
		expect(shortAge(ago(3))).toBe('3d')
		expect(shortAge(ago(6))).toBe('6d')
		expect(shortAge(ago(7))).toBe('1w')
		expect(shortAge(ago(14))).toBe('2w')
		expect(shortAge(ago(29))).toBe('4w')
		expect(shortAge(ago(45))).toBe(
			ago(45).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
		)
	})
})

describe('plainSnippet', () => {
	it('strips markdown marks and keeps the words', () => {
		expect(plainSnippet('> **In one line:** a [link](http://x.y) and `code`')).toBe(
			'In one line: a link and code',
		)
		expect(plainSnippet('## Heading\n- first point')).toBe('Heading first point')
	})

	it('is undefined when nothing is left', () => {
		expect(plainSnippet(null)).toBeUndefined()
		expect(plainSnippet('>  **  **')).toBeUndefined()
	})
})
