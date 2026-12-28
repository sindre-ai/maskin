import {
	chatEmptyCopy,
	chatFilterChips,
	displayCount,
	joinList,
	parseList,
	parseTypes,
	teamOptions,
	toggleItem,
	typeSummary,
} from '@/lib/chat-display'
import { describe, expect, it } from 'vitest'

describe('url lists', () => {
	it('reads a comma list without blanks or repeats', () => {
		expect(parseList('growth, tech,,Growth')).toEqual(['growth', 'tech'])
		expect(parseList(undefined)).toEqual([])
		expect(parseList(['a'])).toEqual([])
	})

	it('keeps only known types, in the fixed order', () => {
		expect(parseTypes('group,bogus,direct')).toEqual(['direct', 'group'])
		expect(parseTypes('')).toEqual([])
	})

	it('writes nothing to the url for an empty list', () => {
		expect(joinList([])).toBeUndefined()
		expect(joinList(['a', 'b'])).toBe('a,b')
	})

	it('toggles an item without regard to case', () => {
		expect(toggleItem(['Growth'], 'growth')).toEqual([])
		expect(toggleItem(['growth'], 'tech')).toEqual(['growth', 'tech'])
	})
})

describe('summaries and count', () => {
	it('reads All or the chosen types joined by a comma', () => {
		expect(typeSummary([])).toBe('All')
		expect(typeSummary(['direct', 'topic'])).toBe('Direct, Topic')
	})

	it('counts Show, Type and Team once each and not Group by', () => {
		expect(displayCount({ show: 'all', types: [], teams: [] })).toBe(0)
		expect(displayCount({ show: 'pinned', types: ['direct', 'group'], teams: ['a', 'b'] })).toBe(3)
		expect(displayCount({ show: 'all', types: ['topic'], teams: [] })).toBe(1)
	})
})

describe('teamOptions', () => {
	it("offers each agent's first tag, A to Z, and nothing for untagged agents or people", () => {
		const options = teamOptions([
			{ id: '1', type: 'agent', tags: ['tech', 'growth'] },
			{ id: '2', type: 'agent', tags: ['Ops'] },
			{ id: '3', type: 'agent', tags: ['ops'] },
			{ id: '4', type: 'agent', tags: [] },
			{ id: '5', type: 'human', tags: ['sales'] },
		])
		// Agent 1's first tag in A to Z order is growth, so tech is not a team.
		expect(options).toEqual(['growth', 'Ops'])
	})

	it('is empty when nobody is tagged', () => {
		expect(teamOptions([{ id: '1', type: 'agent', tags: [] }])).toEqual([])
	})
})

describe('chips', () => {
	it('puts Type before Team and explains Team', () => {
		const chips = chatFilterChips({ types: ['direct', 'topic'], teams: ['growth', 'tech'] })
		expect(chips.map((c) => [c.label, c.value, c.clearLabel])).toEqual([
			['Type', 'Direct, Topic', 'Clear type filter'],
			['Team', 'growth, tech', 'Clear team filter'],
		])
		expect(chips[1].explainer).toBe('Chats with at least one growth or tech agent')
	})

	it('has no chips with no filters', () => {
		expect(chatFilterChips({ types: [], teams: [] })).toEqual([])
	})
})

describe('empty copy', () => {
	it('is null with no filter', () => {
		expect(chatEmptyCopy({ types: [], teams: [] })).toBeNull()
	})

	it('names one type, several types, a team, and a type with a team', () => {
		expect(chatEmptyCopy({ types: ['direct'], teams: [] })).toEqual({
			title: 'No direct chats',
			body: 'Direct chats are one to one, with an agent or a person.',
		})
		expect(chatEmptyCopy({ types: ['direct', 'topic'], teams: [] })).toEqual({
			title: 'No chats of these types',
			body: 'Nothing here yet.',
		})
		expect(chatEmptyCopy({ types: [], teams: ['growth'] })).toEqual({
			title: 'No chats with the growth team',
			body: 'Chats show up here once someone on the team is in the conversation.',
		})
		expect(chatEmptyCopy({ types: ['group'], teams: ['tech'] })?.title).toBe(
			'No group chats with the tech team',
		)
		expect(chatEmptyCopy({ types: [], teams: ['a', 'b'] })?.title).toBe(
			'No chats with the a or b teams',
		)
	})
})
