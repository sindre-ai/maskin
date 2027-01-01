import { beforeEach, describe, expect, it, vi } from 'vitest'

const { loggerError } = vi.hoisted(() => ({ loggerError: vi.fn() }))
vi.mock('../../lib/logger', () => ({
	logger: { error: loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

import { NoAgentServerAlarm } from '../../services/no-agent-server-alarm'

const MIN = 60_000
const info = {
	sessionId: 's-1',
	idempotencyKey: 'k-1',
	red: [{ id: 'a', url: 'https://a.test', reason: 'disk_low: 1000 bytes free, floor 5000' }],
}

describe('NoAgentServerAlarm', () => {
	beforeEach(() => loggerError.mockClear())

	it('stays quiet until the start has waited more than 10 minutes', async () => {
		const alarm = new NoAgentServerAlarm({ getWaitMs: async () => 10 * MIN })
		await expect(alarm.check(info)).resolves.toBe(false)
		expect(loggerError).not.toHaveBeenCalled()
	})

	it('raises one error carrying the red reason after 10 minutes', async () => {
		const alarm = new NoAgentServerAlarm({ getWaitMs: async () => 10 * MIN + 1 })
		await expect(alarm.check(info)).resolves.toBe(true)
		expect(loggerError).toHaveBeenCalledTimes(1)
		const [message, context] = loggerError.mock.calls[0]
		expect(message).toContain('disk_low: 1000 bytes free, floor 5000')
		expect(context.waitedMinutes).toBe(10)
	})

	it('raises at most once per 15 minutes', async () => {
		let now = 0
		const alarm = new NoAgentServerAlarm({ getWaitMs: async () => 30 * MIN, now: () => now })
		expect(await alarm.check(info)).toBe(true)
		now = 14 * MIN
		expect(await alarm.check(info)).toBe(false)
		now = 15 * MIN
		expect(await alarm.check(info)).toBe(true)
		expect(loggerError).toHaveBeenCalledTimes(2)
	})

	it('stays quiet when the queue row is gone', async () => {
		const alarm = new NoAgentServerAlarm({ getWaitMs: async () => null })
		await expect(alarm.check(info)).resolves.toBe(false)
	})

	it('does not start the 15 minute window on a start that has not waited long enough', async () => {
		const waits = [2 * MIN, 12 * MIN]
		const alarm = new NoAgentServerAlarm({ getWaitMs: async () => waits.shift() ?? null })
		expect(await alarm.check(info)).toBe(false)
		expect(await alarm.check(info)).toBe(true)
	})
})
