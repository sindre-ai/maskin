import { describe, expect, it, vi } from 'vitest'
import { createHealthTransitionLogger } from '../lib/host-health'

const make = () => {
	const log = { error: vi.fn(), info: vi.fn() }
	return { log, observe: createHealthTransitionLogger(log) }
}

describe('createHealthTransitionLogger', () => {
	it('stays quiet while health is green', () => {
		const { log, observe } = make()
		observe({ ok: true })
		observe({ ok: true })
		expect(log.error).not.toHaveBeenCalled()
		expect(log.info).not.toHaveBeenCalled()
	})

	it('logs one error when health turns red, with the reason, not one per poll', () => {
		const { log, observe } = make()
		observe({ ok: true })
		observe({ ok: false, reason: 'disk_low: 1.0% free, floor 5%' })
		observe({ ok: false, reason: 'disk_low: 0.9% free, floor 5%' })
		expect(log.error).toHaveBeenCalledTimes(1)
		expect(log.error.mock.calls[0]?.[0]).toContain('disk_low: 1.0% free, floor 5%')
	})

	it('logs when health turns green again, and errors again on the next red', () => {
		const { log, observe } = make()
		observe({ ok: false, reason: 'storage_unavailable: timed out' })
		observe({ ok: true })
		observe({ ok: false, reason: 'storage_unavailable: timed out' })
		expect(log.info).toHaveBeenCalledTimes(1)
		expect(log.error).toHaveBeenCalledTimes(2)
	})

	it('logs at once when the first answer is red', () => {
		const { log, observe } = make()
		observe({ ok: false, reason: 'disk_low: 0 bytes free, floor 1' })
		expect(log.error).toHaveBeenCalledTimes(1)
	})
})
