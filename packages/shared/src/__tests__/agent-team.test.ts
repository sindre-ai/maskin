import { describe, expect, it } from 'vitest'
import { teamKeyOfTags } from '../agent-team'

describe('teamKeyOfTags', () => {
	it('is the first tag A to Z, lowercase', () => {
		expect(teamKeyOfTags(['Sales', 'Ops'])).toBe('ops')
	})

	it('sorts digits by value and ignores case', () => {
		expect(teamKeyOfTags(['Team 10', 'team 2'])).toBe('team 2')
	})

	it('trims and skips blank tags, and is undefined with none', () => {
		expect(teamKeyOfTags(['  ', ' Zed '])).toBe('zed')
		expect(teamKeyOfTags([])).toBeUndefined()
		expect(teamKeyOfTags(undefined)).toBeUndefined()
	})
})
