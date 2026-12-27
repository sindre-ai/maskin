import { describe, expect, it } from 'vitest'
import { amountOfArgs } from '../../../lib/mandates/call-amount'

describe('amountOfArgs', () => {
	it('reads a top-level number or a plain numeric string under a known name', () => {
		expect(amountOfArgs({ amount: 250 })).toBe(250)
		expect(amountOfArgs({ total: '99.5' })).toBe(99.5)
		expect(amountOfArgs({ Amount_Total: '12,5' })).toBe(12.5)
	})

	it('reads the same names one object down', () => {
		expect(amountOfArgs({ invoice: { amount: 40 }, note: 'x' })).toBe(40)
	})

	it('prefers a top-level amount over a nested one', () => {
		expect(amountOfArgs({ amount: 1, invoice: { amount: 40 } })).toBe(1)
	})

	it('gives null when the call has no amount, or one that is not a plain positive number', () => {
		expect(amountOfArgs(undefined)).toBeNull()
		expect(amountOfArgs('500')).toBeNull()
		expect(amountOfArgs([{ amount: 5 }])).toBeNull()
		expect(amountOfArgs({ title: 'Pay 500 kr' })).toBeNull()
		expect(amountOfArgs({ amount: -5 })).toBeNull()
		expect(amountOfArgs({ amount: 'lots' })).toBeNull()
		expect(amountOfArgs({ amount: Number.NaN })).toBeNull()
	})
})
