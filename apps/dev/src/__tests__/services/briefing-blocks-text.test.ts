import { describe, expect, it } from 'vitest'
import type { BriefingBlocks, GoalRow, LastDayBlock } from '../../services/briefing-blocks-data'
import { goalState, rankGoals } from '../../services/briefing-blocks-data'
import {
	BRAND_BLUE,
	briefingBlockParts,
	goalLine,
	statusLine,
	tileList,
} from '../../services/briefing-blocks-text'

const NOW = new Date('2026-12-24T08:00:00Z')
const SINCE = new Date('2026-12-23T08:00:00Z')
const DAY = 86_400_000
const tz = 'Europe/Copenhagen'
const urlFor = (path: string) => `https://app.example${path}?surface=email&block=goals`

const lastDay = (over: Partial<LastDayBlock> = {}): LastDayBlock => ({
	anchorWorkspaceId: 'w1',
	tiles: { tasksDone: 33, inReview: 12, findingsFiled: 154, contactsAdded: 10 },
	touched: { done: 33, inProgress: 19, inReview: 12, blocked: 2 },
	agents: [{ name: 'Prospector', finished: 4 }],
	...over,
})

const goal = (over: Partial<GoalRow> = {}): GoalRow => ({
	title: 'Municipalities reached',
	actual: 44,
	target: 67,
	percent: 66,
	state: 'stalled',
	changedAt: new Date('2026-12-22T10:00:00Z'),
	deadline: new Date('2027-03-31T00:00:00Z'),
	daysLeft: 97,
	path: '/w1/objects/t1',
	...over,
})

describe('goalState', () => {
	const base = { now: NOW, since: SINCE }
	it('is At risk when due within 14 days and under half done', () => {
		const state = goalState({
			...base,
			actual: 0,
			target: 5,
			deadline: new Date(NOW.getTime() + 7 * DAY),
			changedAt: NOW,
		})
		expect(state).toBe('at_risk')
	})
	it('is At risk when the deadline has passed and it is under half done', () => {
		const state = goalState({
			...base,
			actual: 1,
			target: 5,
			deadline: new Date(NOW.getTime() - 2 * DAY),
			changedAt: NOW,
		})
		expect(state).toBe('at_risk')
	})
	it('is not At risk at half done or more, or with the deadline further out', () => {
		const half = goalState({
			...base,
			actual: 3,
			target: 6,
			deadline: new Date(NOW.getTime() + 3 * DAY),
			changedAt: NOW,
		})
		const far = goalState({
			...base,
			actual: 0,
			target: 6,
			deadline: new Date(NOW.getTime() + 30 * DAY),
			changedAt: NOW,
		})
		expect(half).toBe('on_track')
		expect(far).toBe('on_track')
	})
	it('is Stalled with no change since the window start, At risk winning when both apply', () => {
		const stalled = goalState({
			...base,
			actual: 4,
			target: 5,
			deadline: null,
			changedAt: new Date(SINCE.getTime() - 1000),
		})
		const both = goalState({
			...base,
			actual: 0,
			target: 5,
			deadline: new Date(NOW.getTime() + 2 * DAY),
			changedAt: new Date(SINCE.getTime() - 1000),
		})
		expect(stalled).toBe('stalled')
		expect(both).toBe('at_risk')
	})
	it('is On track for a goal changed inside the window', () => {
		const state = goalState({
			...base,
			actual: 1,
			target: 5,
			deadline: null,
			changedAt: NOW,
		})
		expect(state).toBe('on_track')
	})
})

describe('rankGoals', () => {
	it('orders at risk, then stalled, then on track, soonest deadline first', () => {
		const ranked = rankGoals([
			goal({ title: 'C', state: 'on_track' }),
			goal({ title: 'B', state: 'stalled', deadline: new Date('2027-05-01T00:00:00Z') }),
			goal({ title: 'A', state: 'at_risk' }),
			goal({ title: 'D', state: 'stalled', deadline: new Date('2027-02-01T00:00:00Z') }),
		])
		expect(ranked.map((g) => g.title)).toEqual(['A', 'D', 'B', 'C'])
	})
})

describe('tiles and status line', () => {
	it('leaves out a tile with no real number', () => {
		const tiles = tileList(
			lastDay({ tiles: { tasksDone: 3, inReview: 0, findingsFiled: 0, contactsAdded: 1 } }),
		)
		expect(tiles.map((t) => t.label)).toEqual(['tasks done', 'contacts added'])
	})
	it('says one in the singular: 1 task done, 1 finding filed, 1 contact added', () => {
		const tiles = tileList(
			lastDay({ tiles: { tasksDone: 1, inReview: 1, findingsFiled: 1, contactsAdded: 1 } }),
		)
		expect(tiles.map((t) => `${t.value} ${t.label}`)).toEqual([
			'1 task done',
			'1 in review',
			'1 finding filed',
			'1 contact added',
		])
		const two = tileList(
			lastDay({ tiles: { tasksDone: 2, inReview: 0, findingsFiled: 2, contactsAdded: 2 } }),
		)
		expect(two.map((t) => t.label)).toEqual(['tasks done', 'findings filed', 'contacts added'])
	})
	it('says findings, never insights, and leaves out empty status parts', () => {
		expect(tileList(lastDay()).map((t) => t.label)).toContain('findings filed')
		expect(statusLine({ done: 33, inProgress: 0, inReview: 12, blocked: 2 })).toBe(
			'33 done · 12 in review · 2 blocked',
		)
		expect(statusLine({ done: 0, inProgress: 0, inReview: 0, blocked: 0 })).toBe('')
	})
})

describe('goalLine', () => {
	it('writes one short line per chip', () => {
		expect(
			goalLine(
				goal({ state: 'at_risk', daysLeft: 7, deadline: new Date('2026-12-31T00:00:00Z') }),
				tz,
			),
		).toBe('7 days left. Due 31 Dec.')
		expect(
			goalLine(
				goal({ state: 'at_risk', daysLeft: 1, deadline: new Date('2026-12-25T00:00:00Z') }),
				tz,
			),
		).toBe('1 day left. Due 25 Dec.')
		expect(
			goalLine(
				goal({ state: 'at_risk', daysLeft: -3, deadline: new Date('2026-12-21T00:00:00Z') }),
				tz,
			),
		).toBe('Overdue. Was due 21 Dec.')
		expect(goalLine(goal(), tz)).toBe('No change since 22 Dec. Due 31 Mar.')
		expect(goalLine(goal({ state: 'on_track', deadline: null }), tz)).toBe('Last change 22 Dec.')
	})
})

describe('briefingBlockParts', () => {
	const blocks: BriefingBlocks = { lastDay: lastDay(), goals: [goal()] }

	it('lists both blocks in order in text and html, from the same data', () => {
		const parts = briefingBlockParts(blocks, { timezone: tz, urlFor })
		expect(parts.lastDay.text).toEqual([
			'Last 24 hours',
			'33 tasks done · 12 in review · 154 findings filed · 10 contacts added',
			'33 done · 19 in progress · 12 in review · 2 blocked',
			'Prospector finished 4 tasks',
		])
		expect(parts.goals.text).toEqual([
			'Goals',
			'Municipalities reached: 44 of 67 (66%)',
			'Stalled. No change since 22 Dec. Due 31 Mar.',
		])
		const html = [...parts.lastDay.html, ...parts.goals.html].join('')
		expect(html.indexOf('Last 24 hours')).toBeLessThan(html.indexOf('>Goals<'))
		expect(html).toContain('<b>Prospector</b> finished 4 tasks')
		expect(html).toContain('width="66%"')
		expect(html).toContain('width="34%"')
		expect(html).toContain(BRAND_BLUE)
		expect(html).toContain('https://app.example/w1/objects/t1?surface=email&amp;block=goals')
		expect(html).not.toMatch(/<img/i)
	})

	it('renders nothing for a block with no data, heading included', () => {
		const parts = briefingBlockParts({ lastDay: null, goals: [] }, { timezone: tz, urlFor })
		expect(parts.lastDay).toEqual({ text: [], html: [] })
		expect(parts.goals).toEqual({ text: [], html: [] })
	})

	it('leaves the tiles out and keeps agent rows when only agents have a number', () => {
		const parts = briefingBlockParts(
			{
				lastDay: lastDay({
					tiles: { tasksDone: 0, inReview: 0, findingsFiled: 0, contactsAdded: 0 },
					touched: { done: 0, inProgress: 0, inReview: 0, blocked: 0 },
					agents: [{ name: 'Prospector', finished: 1 }],
				}),
				goals: [],
			},
			{ timezone: tz, urlFor },
		)
		expect(parts.lastDay.text).toEqual(['Last 24 hours', 'Prospector finished 1 task'])
		expect(parts.goals.html).toEqual([])
	})

	it('draws a 0 and a 100 percent bar as a single cell', () => {
		const zero = briefingBlockParts(
			{ lastDay: null, goals: [goal({ percent: 0, actual: 0 })] },
			{ timezone: tz, urlFor },
		).goals.html.join('')
		const full = briefingBlockParts(
			{ lastDay: null, goals: [goal({ percent: 100, actual: 67 })] },
			{ timezone: tz, urlFor },
		).goals.html.join('')
		expect(zero).not.toContain('width="0%"')
		expect(full).not.toContain('width="0%"')
		expect(full).toContain(`bgcolor="${BRAND_BLUE}"`)
	})

	it('never uses the words bet, define, ideas, paused, insights or cards', () => {
		const parts = briefingBlockParts(blocks, { timezone: tz, urlFor })
		const all = [...parts.lastDay.text, ...parts.goals.text].join(' ').toLowerCase()
		for (const word of ['bet', 'define', 'ideas', 'paused', 'insights', 'cards']) {
			expect(all).not.toMatch(new RegExp(`\\b${word}\\b`))
		}
	})
})
