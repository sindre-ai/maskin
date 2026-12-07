import {
	EXPAND_MIN_CHARS,
	expandedBox,
	isExpandShortcut,
	shouldOfferExpand,
} from '@/lib/composer-expand'
import { describe, expect, it } from 'vitest'

const key = (over: Partial<Parameters<typeof isExpandShortcut>[0]>) => ({
	key: 'E',
	shiftKey: true,
	ctrlKey: true,
	metaKey: false,
	...over,
})

describe('shouldOfferExpand', () => {
	it('offers the view at 600 characters or when the field is capped', () => {
		expect(shouldOfferExpand(EXPAND_MIN_CHARS - 1, false)).toBe(false)
		expect(shouldOfferExpand(EXPAND_MIN_CHARS, false)).toBe(true)
		expect(shouldOfferExpand(40, true)).toBe(true)
	})
})

describe('isExpandShortcut', () => {
	it('is Ctrl or Cmd Shift E', () => {
		expect(isExpandShortcut(key({}))).toBe(true)
		expect(isExpandShortcut(key({ ctrlKey: false, metaKey: true, key: 'e' }))).toBe(true)
	})
	it('is not E alone, Shift E alone or another letter', () => {
		expect(isExpandShortcut(key({ ctrlKey: false }))).toBe(false)
		expect(isExpandShortcut(key({ shiftKey: false }))).toBe(false)
		expect(isExpandShortcut(key({ key: 'R' }))).toBe(false)
	})
})

describe('expandedBox', () => {
	const main = { top: 8, left: 224, right: 1432, bottom: 892 }
	it('sits below the header and beside the sidebar on a desktop window', () => {
		expect(expandedBox(main, 56, { width: 1440, height: 900 })).toEqual({
			top: 64,
			left: 224,
			right: 8,
			bottom: 8,
		})
	})
	it('covers the whole window at 640px and below', () => {
		expect(expandedBox(main, 56, { width: 640, height: 900 })).toBeNull()
	})
	it('covers the whole window when there is no content area to measure', () => {
		expect(expandedBox(null, 0, { width: 1440, height: 900 })).toBeNull()
	})
})
