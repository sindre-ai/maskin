import {
	type ListSection,
	countLine,
	emptyTitle,
	listMenu,
	listPills,
	menuRowsOf,
	pickRow,
	sectionFromDisplay,
} from '@/lib/list-search'
import { describe, expect, it, vi } from 'vitest'

function section(over: Partial<ListSection> & Pick<ListSection, 'id' | 'heading'>): ListSection {
	return {
		options: [],
		selected: [],
		onSelect: () => {},
		onRemove: () => {},
		...over,
	}
}

const show = section({
	id: 'show',
	heading: 'Show',
	options: [
		{ id: 'unread', label: 'Unread' },
		{ id: 'working', label: 'Working' },
		{ id: 'later', label: 'Later' },
	],
})
const team = section({
	id: 'team',
	heading: 'Team',
	options: [
		{ id: 'Growth', label: 'Growth' },
		{ id: 'Product Marketing', label: 'Product Marketing' },
	],
})
const people = section({
	id: 'with',
	heading: 'With',
	options: [
		{
			id: 'Strategist',
			label: 'Strategist',
			actor: { id: 'a1', name: 'Strategist', type: 'agent' },
		},
	],
})

describe('listMenu', () => {
	it('is null without an @word', () => {
		expect(listMenu('plain words', [show])).toBeNull()
	})

	it('lists every section with its options right after a bare @', () => {
		const groups = listMenu('@', [show, team, people])
		expect(groups?.map((g) => g.section.id)).toEqual(['show', 'team', 'with'])
		expect(menuRowsOf(groups).map((r) => r.id)).toEqual([
			'show:unread',
			'show:working',
			'show:later',
			'team:Growth',
			'team:Product Marketing',
			'with:Strategist',
		])
	})

	it('filters by the start of any word and says so when a section has nothing', () => {
		const groups = listMenu('words @mark', [show, team, people])
		expect(menuRowsOf(groups).map((r) => r.id)).toEqual(['team:Product Marketing'])
		expect(groups?.find((g) => g.section.id === 'show')?.empty).toBe(
			'Nothing in show starts with “@mark”.',
		)
		expect(groups?.find((g) => g.section.id === 'with')?.empty).toBe('Nobody named “mark”.')
	})

	it('matches a name with a space typed after the @', () => {
		const groups = listMenu('@product mark', [team])
		expect(menuRowsOf(groups).map((r) => r.id)).toEqual(['team:Product Marketing'])
	})

	it('lists the whole section when its heading is typed', () => {
		const groups = listMenu('@show', [show, team])
		expect(menuRowsOf(groups).map((r) => r.id)).toEqual([
			'show:unread',
			'show:working',
			'show:later',
		])
	})

	it('leaves out options that are on, and a section left with nothing when no letters are typed', () => {
		const on = { ...show, selected: ['unread', 'working', 'later'] }
		const groups = listMenu('@', [on, team])
		expect(groups?.map((g) => g.section.id)).toEqual(['team'])
	})
})

describe('pickRow', () => {
	it('selects the option and takes the @word out of the text', () => {
		const onSelect = vi.fn()
		const groups = listMenu('find @un', [{ ...show, onSelect }])
		const row = menuRowsOf(groups)[0]
		expect(pickRow('find @un', row)).toBe('find ')
		expect(onSelect).toHaveBeenCalledWith('unread')
	})
})

describe('listPills', () => {
	it('labels a value pill with its section and a person with the name alone', () => {
		const pills = listPills([
			{ ...show, selected: ['unread'] },
			{ ...people, selected: ['Strategist'] },
			{ ...team, selected: ['Gone'] },
		])
		expect(pills.map((p) => p.label)).toEqual(['Show: Unread', 'Strategist', 'Team: Gone'])
	})
})

describe('sectionFromDisplay', () => {
	it('reads active options as selected and toggles only when the state would change', () => {
		const on = vi.fn()
		const off = vi.fn()
		const s = sectionFromDisplay({
			id: 'status',
			label: 'Status',
			summary: '',
			options: [
				{ id: 'idle', label: 'Idle', active: true, onToggle: off },
				{ id: 'failed', label: 'Failed', active: false, onToggle: on },
			],
		})
		expect(s.selected).toEqual(['idle'])
		s.onSelect('idle')
		s.onRemove('failed')
		expect(on).not.toHaveBeenCalled()
		expect(off).not.toHaveBeenCalled()
		s.onSelect('failed')
		s.onRemove('idle')
		expect(on).toHaveBeenCalledTimes(1)
		expect(off).toHaveBeenCalledTimes(1)
	})
})

describe('copy', () => {
	const chats = { singular: 'chat', plural: 'chats' }
	it('counts with nothing typed and with words or pills', () => {
		expect(countLine(chats, 5, 5, false)).toBe('5 chats')
		expect(countLine(chats, 1, 1, false)).toBe('1 chat')
		expect(countLine({ singular: 'item', plural: 'items' }, 2, 6, true)).toBe('2 of 6 items')
	})
	it('names the words, or the filters when there are none', () => {
		expect(emptyTitle(chats, 'xy')).toBe('No chats match “xy”')
		expect(emptyTitle(chats, '  ')).toBe('No chats match these filters')
	})
})
