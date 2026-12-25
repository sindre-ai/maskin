import { describe, expect, it } from 'vitest'
import {
	DEFAULT_PASSKEY_ORIGINS,
	DEFAULT_PASSKEY_RP_ID,
	counterAdvanced,
	getPasskeyRp,
} from '../../lib/passkeys'

describe('passkey site address', () => {
	// A passkey is tied to this id for good. If this test fails, do not edit the expectation to make
	// it pass: every passkey already added would stop working. See the doc comment on the constant.
	it('is fixed to maskin.io', () => {
		expect(DEFAULT_PASSKEY_RP_ID).toBe('maskin.io')
		expect(DEFAULT_PASSKEY_ORIGINS).toEqual(['https://maskin.io'])
		expect(getPasskeyRp({})).toEqual({
			rpId: 'maskin.io',
			origins: ['https://maskin.io'],
			rpName: 'Maskin',
		})
	})

	it('takes a different site only from the environment', () => {
		expect(
			getPasskeyRp({ PASSKEY_RP_ID: 'localhost', PASSKEY_ORIGINS: 'http://localhost:5173/, ' }),
		).toMatchObject({ rpId: 'localhost', origins: ['http://localhost:5173'] })
	})
})

describe('counterAdvanced', () => {
	it('accepts a rising counter and refuses an equal or lower one', () => {
		expect(counterAdvanced(4, 5)).toBe(true)
		expect(counterAdvanced(5, 5)).toBe(false)
		expect(counterAdvanced(5, 3)).toBe(false)
	})

	it('accepts a passkey that never counts (0 against 0)', () => {
		expect(counterAdvanced(0, 0)).toBe(true)
	})

	it('refuses 0 once a counter was seen', () => {
		expect(counterAdvanced(2, 0)).toBe(false)
	})
})
