import { describe, expect, it, vi } from 'vitest'
import type { DigestLine } from '../../lib/held-sends/digest'
import {
	type AutoActionRow,
	MAX_AUTO_ACTION_ROWS,
	loadAutoActions,
	rowsOfDigest,
	shapeAutoActions,
} from '../../services/briefing-auto-actions-data'

const { buildAutoActionDigest } = vi.hoisted(() => ({ buildAutoActionDigest: vi.fn() }))
vi.mock('../../lib/held-sends/digest', () => ({ buildAutoActionDigest }))

const W = { id: 'w1', name: 'Vaerksted' }

function line(id: string, at: string, over: Partial<DigestLine> = {}): DigestLine {
	return {
		action_id: id,
		object_id: `o-${id}`,
		kind: 'email',
		agent_id: 'ag1',
		agent_name: 'Sales Rep',
		tier: 'do_and_tell',
		at,
		why_path: `/w1/why/o-${id}`,
		taps: { not_gone: `/api/held-sends/${id}/not-gone`, put_back: null },
		...over,
	}
}

const none = { done: [], checked: [], cancelled: [], back_to_ask: [], row_drops: [] }

describe('rowsOfDigest', () => {
	it('turns each list into rows with the open tap', () => {
		const rows = rowsOfDigest(W, {
			...none,
			done: [line('a', '2026-12-24T05:00:00Z')],
			cancelled: [line('b', '2026-12-24T05:10:00Z', { taps: { not_gone: null, put_back: null } })],
		})
		expect(rows.map((r) => [r.actionId, r.state, r.tap])).toEqual([
			['a', 'done', 'not_gone'],
			['b', 'cancelled', null],
		])
	})

	it('an action that dropped is one row, with Put back, not also a done row', () => {
		const dropped = line('a', '2026-12-24T06:00:00Z', {
			taps: { not_gone: null, put_back: '/api/held-sends/a/put-back' },
		})
		const rows = rowsOfDigest(W, {
			...none,
			done: [line('a', '2026-12-24T05:00:00Z')],
			row_drops: [dropped],
		})
		expect(rows.map((r) => [r.actionId, r.state, r.tap])).toEqual([['a', 'dropped', 'put_back']])
	})
})

describe('shapeAutoActions', () => {
	const row = (id: string, state: AutoActionRow['state'], at: string): AutoActionRow => ({
		actionId: id,
		workspaceId: 'w1',
		workspaceName: 'Vaerksted',
		agentName: null,
		kind: 'email',
		state,
		at: new Date(at),
		whyPath: `/w1/why/${id}`,
		tap: null,
	})

	it('is null with no rows, so the mail leaves the block out', () => {
		expect(shapeAutoActions([])).toBeNull()
	})

	it('puts drops first, then the newest, caps the rows and counts the rest', () => {
		const block = shapeAutoActions([
			row('old', 'done', '2026-12-24T01:00:00Z'),
			row('new', 'done', '2026-12-24T05:00:00Z'),
			row('drop', 'dropped', '2026-12-24T02:00:00Z'),
			row('mid', 'done', '2026-12-24T03:00:00Z'),
			row('x', 'done', '2026-12-24T00:00:00Z'),
		])
		expect(block?.rows.map((r) => r.actionId)).toEqual(['drop', 'new', 'mid'])
		expect(block?.rows).toHaveLength(MAX_AUTO_ACTION_ROWS)
		expect(block?.more).toBe(2)
		expect(block?.anchorWorkspaceId).toBe('w1')
	})
})

describe('loadAutoActions', () => {
	const input = (role: string) => ({
		workspaces: [{ id: 'w1', name: 'Vaerksted', role }],
		now: new Date('2026-12-24T08:00:00Z'),
		timezone: 'Europe/Copenhagen',
	})

	it('gives a member no block and does not read the workspace', async () => {
		buildAutoActionDigest.mockClear()
		expect(await loadAutoActions({} as never, input('member'))).toBeNull()
		expect(buildAutoActionDigest).not.toHaveBeenCalled()
	})

	it('gives an owner the rows of their workspace', async () => {
		buildAutoActionDigest.mockResolvedValueOnce({
			...none,
			done: [line('a', '2026-12-24T05:00:00Z')],
		})
		const block = await loadAutoActions({} as never, input('owner'))
		expect(block?.rows.map((r) => r.actionId)).toEqual(['a'])
	})
})
