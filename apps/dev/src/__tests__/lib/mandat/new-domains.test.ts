import { BURST_NEW_DOMAINS, newDomainReason } from '@mandat/api'
import { describe, expect, it } from 'vitest'
import { autoPauseCard } from '../../../lib/mandates/pause-notice'

describe('newDomainReason', () => {
	it('is null below the line, one new domain being normal', () => {
		expect(newDomainReason(1)).toBeNull()
		expect(newDomainReason(BURST_NEW_DOMAINS - 1)).toBeNull()
	})
	it('names the count at the line', () => {
		expect(newDomainReason(BURST_NEW_DOMAINS)).toContain(`${BURST_NEW_DOMAINS} new recipient`)
	})
})

describe('autoPauseCard', () => {
	it('names the agent and the reason, and keeps the chief of staff off the resume', () => {
		const card = autoPauseCard({
			agentName: 'Sales Rep',
			reason: 'It spent 2500 kr in 10 minutes.',
		})
		expect(card.headline).toBe('Resume Sales Rep after it paused itself?')
		expect(card.rationale).toContain('2500 kr')
		expect(card.chiefOfStaffText).toContain('Do not resume it yourself')
	})
})
