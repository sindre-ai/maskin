import { describe, expect, it } from 'vitest'
import { isOutsiderAccessEnabled } from '../outsider-access'

describe('isOutsiderAccessEnabled', () => {
	it('is off when unset, empty or anything but true or 1', () => {
		expect(isOutsiderAccessEnabled(undefined)).toBe(false)
		expect(isOutsiderAccessEnabled('')).toBe(false)
		expect(isOutsiderAccessEnabled('yes')).toBe(false)
		expect(isOutsiderAccessEnabled('false')).toBe(false)
		expect(isOutsiderAccessEnabled('0')).toBe(false)
	})

	it('is on for true or 1, ignoring case and spaces', () => {
		expect(isOutsiderAccessEnabled('true')).toBe(true)
		expect(isOutsiderAccessEnabled(' TRUE ')).toBe(true)
		expect(isOutsiderAccessEnabled('1')).toBe(true)
	})
})
