import type { Database } from '@maskin/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const followUp = vi.fn(async (..._a: unknown[]) => ({ eventId: 9 }))
vi.mock('../../../lib/mandates/record', () => ({
	recordGateFollowUp: (...a: unknown[]) => followUp(...a),
}))

import { recordToolEnding, referenceOfToolResult } from '../../../lib/mandates/tool-outcome'

const base = { workspaceId: 'ws-1', actorId: 'agent-1' }

describe('referenceOfToolResult', () => {
	it('reads the tool’s own id from the structured result only', () => {
		expect(referenceOfToolResult({ structuredContent: { id: 'ISS-1' } })).toBe('ISS-1')
		expect(referenceOfToolResult({ structuredContent: { messageId: 12 } })).toBe('12')
	})

	it('never reads text content', () => {
		expect(
			referenceOfToolResult({ content: [{ type: 'text', text: '{"id":"x"}' }] }),
		).toBeUndefined()
		expect(referenceOfToolResult(undefined)).toBeUndefined()
		expect(referenceOfToolResult({ structuredContent: { id: 'x'.repeat(201) } })).toBeUndefined()
	})
})

describe('recordToolEnding', () => {
	beforeEach(() => followUp.mockClear())

	it('verified when the tool gave a reference', async () => {
		await recordToolEnding({} as Database, {
			...base,
			decisionEventId: 5,
			ending: 'done',
			reference: 'abc',
		})
		expect(followUp).toHaveBeenCalledWith(expect.anything(), {
			workspaceId: 'ws-1',
			actorId: 'agent-1',
			decisionEventId: 5,
			payload: { kind: 'outcome', outcome: 'done', done: 'verified', reference: 'abc' },
		})
	})

	it.each(['failed', 'refused', 'held'] as const)('%s is unverified', async (ending) => {
		await recordToolEnding({} as Database, { ...base, decisionEventId: 5, ending })
		expect(followUp.mock.calls[0]?.[1]).toMatchObject({
			payload: { kind: 'outcome', outcome: ending, done: 'unverified' },
		})
	})

	it('writes nothing for a call with no decision record', async () => {
		await recordToolEnding({} as Database, { ...base, decisionEventId: null, ending: 'done' })
		expect(followUp).not.toHaveBeenCalled()
	})

	it('never throws when the write fails', async () => {
		followUp.mockRejectedValueOnce(new Error('db down'))
		await expect(
			recordToolEnding({} as Database, { ...base, decisionEventId: 5, ending: 'done' }),
		).resolves.toBeUndefined()
	})
})
