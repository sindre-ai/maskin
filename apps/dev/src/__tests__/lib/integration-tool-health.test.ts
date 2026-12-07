import { describe, expect, it, vi } from 'vitest'
import {
	TOOL_SERVER_HEALTH_KEY,
	readToolServerHealth,
	recordToolServerOutcome,
} from '../../lib/integration-tool-health'

describe('readToolServerHealth', () => {
	const stored = {
		state: 'absent',
		reason: 'The tool server did not start.',
		at: '2026-12-02T10:00:00.000Z',
	}

	it('reads a stored result', () => {
		expect(readToolServerHealth({ [TOOL_SERVER_HEALTH_KEY]: stored })).toEqual(stored)
	})

	it('reads nothing from a row with no result or other metadata', () => {
		expect(readToolServerHealth(null)).toBeNull()
		expect(readToolServerHealth({})).toBeNull()
		expect(readToolServerHealth({ installed_loop_id: 'x' })).toBeNull()
	})

	it('reads nothing from a result of the wrong shape', () => {
		expect(readToolServerHealth({ [TOOL_SERVER_HEALTH_KEY]: 'failed' })).toBeNull()
		expect(
			readToolServerHealth({ [TOOL_SERVER_HEALTH_KEY]: { ...stored, state: 'connected' } }),
		).toBeNull()
		expect(readToolServerHealth({ [TOOL_SERVER_HEALTH_KEY]: { ...stored, at: 5 } })).toBeNull()
	})
})

describe('recordToolServerOutcome', () => {
	function fakeDb() {
		const where = vi.fn().mockResolvedValue(undefined)
		const set = vi.fn().mockReturnValue({ where })
		const update = vi.fn().mockReturnValue({ set })
		return { db: { update } as never, update, set, where }
	}
	const target = { integrationId: 'int-1', workspaceId: 'ws-1' }

	it('writes one update for a failure and one for a clear', async () => {
		const failed = fakeDb()
		await recordToolServerOutcome(failed.db, target, { name: 's', state: 'failed' })
		expect(failed.update).toHaveBeenCalledTimes(1)
		expect(failed.set).toHaveBeenCalledTimes(1)
		expect(failed.where).toHaveBeenCalledTimes(1)

		const cleared = fakeDb()
		await recordToolServerOutcome(cleared.db, target, { name: 's', state: 'connected' })
		expect(cleared.update).toHaveBeenCalledTimes(1)
		expect(cleared.where).toHaveBeenCalledTimes(1)
	})
})
