import { BURST_ACTIONS, BURST_SPEND_KR, burstReason } from '@mandat/api'
import { describe, expect, it } from 'vitest'

describe('burstReason', () => {
	it('is null below both lines', () => {
		expect(burstReason({ actions: BURST_ACTIONS - 1, spendKr: BURST_SPEND_KR - 1 })).toBeNull()
	})
	it('names the actions when they reach the line', () => {
		expect(burstReason({ actions: BURST_ACTIONS, spendKr: 0 })).toContain(
			`${BURST_ACTIONS} actions`,
		)
	})
	it('names the kr when spend reaches the line', () => {
		expect(burstReason({ actions: 0, spendKr: BURST_SPEND_KR })).toContain(`${BURST_SPEND_KR} kr`)
	})
})
