import { beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

import type { Database } from '@maskin/db'
import { maybeTrackSheetLineAnswered, parseLineReply } from '../../../lib/analytics/sheet-events'

/** A db whose every select resolves to the next queued row list, whatever the chain looks like. */
function fakeDb(...results: unknown[][]): Database {
	const queue = [...results]
	const chain = (): unknown => {
		const node: Record<string, unknown> = Promise.resolve(queue.shift() ?? []) as never
		for (const m of ['from', 'where', 'limit']) node[m] = () => node
		return node
	}
	return { select: () => chain() } as unknown as Database
}

beforeEach(() => {
	capturePosthogEventMock.mockReset()
	capturePosthogEventMock.mockResolvedValue(undefined)
})

const cardAt = new Date('2026-12-25T08:00:00Z')
const card = {
	data: { decision: { kind: 'decision', drafts: [{ id: 'd1' }, { id: 'd2' }] } },
	createdAt: cardAt,
}
const reply = {
	workspaceId: 'ws-1',
	actorId: 'human-1',
	objectId: 'obj-1',
	parentEventId: 10,
	commentId: 11,
	commentAt: new Date('2026-12-25T08:05:00Z'),
	content: 'Send: Reply to Anna Hansen (d1)',
}

describe('parseLineReply', () => {
	it('reads the send and the skip reply of one line', () => {
		expect(parseLineReply('Send: Message to Anna (d1)')).toEqual({ action: 'send', lineId: 'd1' })
		expect(parseLineReply('Skip: Message (abc-123)')).toEqual({ action: 'skip', lineId: 'abc-123' })
	})

	it('ignores text that is not a line answer', () => {
		expect(parseLineReply('Send it')).toBeNull()
		expect(parseLineReply('Skip: Message')).toBeNull()
		expect(parseLineReply('Looks good (d1)')).toBeNull()
	})
})

describe('maybeTrackSheetLineAnswered', () => {
	it('emits once for a tap on one line, with the kind and the seconds, and no text', async () => {
		await maybeTrackSheetLineAnswered(fakeDb([card], []), reply)

		expect(capturePosthogEventMock).toHaveBeenCalledOnce()
		expect(capturePosthogEventMock).toHaveBeenCalledWith('sheet_line_answered', 'human-1', {
			workspace_id: 'ws-1',
			card_id: '10',
			line_id: 'd1',
			card_kind: 'decision',
			action: 'send',
			seconds_to_action: 300,
		})
		expect(JSON.stringify(capturePosthogEventMock.mock.calls)).not.toContain('Anna')
	})

	it('counts a Skip the same way', async () => {
		await maybeTrackSheetLineAnswered(fakeDb([card], []), {
			...reply,
			content: 'Skip: Reply to Anna Hansen (d2)',
		})
		expect(capturePosthogEventMock).toHaveBeenCalledWith(
			'sheet_line_answered',
			'human-1',
			expect.objectContaining({ line_id: 'd2', action: 'skip' }),
		)
	})

	it('does not emit again when the same line was already answered', async () => {
		await maybeTrackSheetLineAnswered(fakeDb([card], [{ id: 9 }]), reply)
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})

	it('stays quiet for a line the card does not have, and for a plain reply', async () => {
		await maybeTrackSheetLineAnswered(fakeDb([card], []), {
			...reply,
			content: 'Send: Reply (zzz)',
		})
		await maybeTrackSheetLineAnswered(fakeDb([card], []), { ...reply, content: 'Looks fine' })
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})

	it('stays quiet when the parent is not a card with lines', async () => {
		await maybeTrackSheetLineAnswered(
			fakeDb([{ data: { decision: { options: [] } }, createdAt: cardAt }], []),
			reply,
		)
		await maybeTrackSheetLineAnswered(fakeDb([], []), reply)
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})

	it('never throws when the capture or the lookup fails', async () => {
		capturePosthogEventMock.mockRejectedValueOnce(new Error('network'))
		await expect(maybeTrackSheetLineAnswered(fakeDb([card], []), reply)).resolves.toBeUndefined()
		const broken = {
			select: () => {
				throw new Error('db')
			},
		} as unknown as Database
		await expect(maybeTrackSheetLineAnswered(broken, reply)).resolves.toBeUndefined()
	})
})
