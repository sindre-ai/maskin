import { describe, expect, it } from 'vitest'
import { amountInKrOfArgs, amountOfArgs } from '../../../lib/mandates/call-amount'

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

describe('amountInKrOfArgs', () => {
	it('counts a call with no currency as kr', () => {
		expect(amountInKrOfArgs({ amount: 250 })).toBe(250)
	})

	it('converts another currency at the fixed rate, rounded up', () => {
		expect(amountInKrOfArgs({ amount: 100, currency: 'DKK' })).toBe(100)
		expect(amountInKrOfArgs({ amount: 100, currency: 'eur' })).toBe(750)
		expect(amountInKrOfArgs({ invoice: { amount: 10.1, currencyCode: 'USD' } })).toBe(71)
	})

	it('reads a currency named at the top when the amount is one object down', () => {
		const named = (currency: unknown) => ({ currency: 'EUR', invoice: { amount: 100, currency } })
		expect(amountInKrOfArgs({ currency: 'EUR', invoice: { amount: 100 } })).toBe(750)
		expect(amountInKrOfArgs(named('DKK'))).toBe(100)
		expect(amountInKrOfArgs(named(5))).toBe(1000)
	})

	it('counts a currency it cannot read at a high rate, never as kr', () => {
		expect(amountInKrOfArgs({ amount: 100, currency: 'XYZ' })).toBe(1000)
		expect(amountInKrOfArgs({ amount: 100, currency: 5 })).toBe(1000)
	})

	it('gives null when there is no amount', () => {
		expect(amountInKrOfArgs({ currency: 'EUR' })).toBeNull()
	})
})
