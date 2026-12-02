import {
	CONVERSATION_MIN,
	DRAWER_WIDTH,
	LIST_WIDTH,
	LIST_WIDTH_NARROW,
	RAIL_WIDTH,
	chatColumns,
} from '@/lib/chat-columns'
import { describe, expect, it } from 'vitest'

describe('chatColumns', () => {
	it('never folds anything while the drawer is shut', () => {
		expect(chatColumns({ width: 700, listWidth: LIST_WIDTH, drawerOpen: false })).toEqual({
			list: 'full',
			drawer: 'inline',
		})
	})

	it('keeps the full list when the conversation still gets its minimum', () => {
		const width = LIST_WIDTH + DRAWER_WIDTH + CONVERSATION_MIN
		expect(chatColumns({ width, listWidth: LIST_WIDTH, drawerOpen: true })).toEqual({
			list: 'full',
			drawer: 'inline',
		})
	})

	it('folds the list to a rail one pixel before the conversation would drop under the minimum', () => {
		const width = LIST_WIDTH + DRAWER_WIDTH + CONVERSATION_MIN - 1
		expect(chatColumns({ width, listWidth: LIST_WIDTH, drawerOpen: true })).toEqual({
			list: 'rail',
			drawer: 'inline',
		})
	})

	it('slides the drawer over the conversation when even the rail leaves too little', () => {
		const width = RAIL_WIDTH + DRAWER_WIDTH + CONVERSATION_MIN - 1
		expect(chatColumns({ width, listWidth: LIST_WIDTH_NARROW, drawerOpen: true })).toEqual({
			list: 'full',
			drawer: 'overlay',
		})
	})

	it('leaves the conversation at 520 or more in every mode that keeps columns', () => {
		for (let width = 600; width <= 1800; width += 7) {
			const { list, drawer } = chatColumns({ width, listWidth: LIST_WIDTH, drawerOpen: true })
			if (drawer === 'overlay') continue
			const conversation = width - (list === 'rail' ? RAIL_WIDTH : LIST_WIDTH) - DRAWER_WIDTH
			expect(conversation).toBeGreaterThanOrEqual(CONVERSATION_MIN)
		}
	})
})
