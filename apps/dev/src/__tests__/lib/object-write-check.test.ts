import type { Database } from '@maskin/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
	type ObjectWriteTarget,
	classifyObjectWrite,
	holdAgentObjectWrite,
} from '../../lib/object-write-check'
import type { ObjectWriteRung } from '../../lib/object-write-rung'

const { rungMock } = vi.hoisted(() => ({ rungMock: vi.fn() }))
vi.mock('../../lib/object-write-rung', () => ({ resolveObjectWriteRung: rungMock }))

const AGENT = 'agent-1'
const OTHER = 'agent-2'
const db = {} as Database

function target(overrides: Partial<ObjectWriteTarget> = {}): ObjectWriteTarget {
	return {
		id: 'object-1',
		workspaceId: 'workspace-1',
		type: 'task',
		status: 'todo',
		createdBy: AGENT,
		...overrides,
	}
}

function classify(
	existing: ObjectWriteTarget,
	patch: Parameters<typeof classifyObjectWrite>[0]['patch'],
	opts: { actorType?: string; via?: 'update' | 'bulk_update' | 'delete' | 'uninstall_flow' } = {},
) {
	return classifyObjectWrite({
		// 'in' so a caller can pass an undefined actor type on purpose.
		actorType: 'actorType' in opts ? opts.actorType : 'agent',
		actorId: AGENT,
		existing,
		via: opts.via ?? 'update',
		patch,
	})
}

describe('classifyObjectWrite: the status short list', () => {
	it.each([
		['bet', 'define', 'active'],
		['bet', 'active', 'live'],
		['bet', 'live', 'succeeded'],
		['bet', 'live', 'failed'],
		['knowledge', 'draft', 'validated'],
	])('checks %s %s to %s', (type, from, to) => {
		expect(classify(target({ type, status: from }), { status: to })).toEqual(['status_change'])
	})

	it.each([
		['bet', 'opportunity', 'define'],
		['bet', 'define', 'live'],
		['bet', 'active', 'paused'],
		['task', 'in_review', 'validated'],
		['task', 'todo', 'in_progress'],
		['knowledge', 'validated', 'draft'],
	])('does not check %s %s to %s on its own work', (type, from, to) => {
		expect(classify(target({ type, status: from }), { status: to })).toEqual([])
	})

	it('checks a move to succeeded or failed on any type', () => {
		expect(classify(target({ type: 'task', status: 'in_progress' }), { status: 'failed' })).toEqual(
			['status_change'],
		)
	})

	it('does not check a status the object is already in', () => {
		expect(classify(target({ type: 'bet', status: 'active' }), { status: 'active' })).toEqual([])
	})
})

describe('classifyObjectWrite: archive, delete and others’ work', () => {
	it('checks a move to archived as an archive, not a status change', () => {
		expect(classify(target({ status: 'done' }), { status: 'archived' })).toEqual(['archive'])
	})

	it('checks a delete and an uninstall of a flow', () => {
		expect(classify(target(), undefined, { via: 'delete' })).toEqual(['delete'])
		expect(classify(target({ type: 'loop' }), undefined, { via: 'uninstall_flow' })).toEqual([
			'delete',
		])
	})

	it('checks any edit of an object another actor created', () => {
		const theirs = target({ createdBy: OTHER })
		expect(classify(theirs, { title: 'New' })).toEqual(['edit_others_work'])
		expect(classify(theirs, { append: 'more' })).toEqual(['edit_others_work'])
		expect(classify(theirs, { metadata: { a: 1 } })).toEqual(['edit_others_work'])
		expect(classify(theirs, { status: 'in_progress' })).toEqual(['edit_others_work'])
	})

	it('treats an object with no creator as another’s', () => {
		expect(classify(target({ createdBy: null }), { title: 'New' })).toEqual(['edit_others_work'])
	})

	it('reports every kind a write is: a short list move on another actor’s bet', () => {
		expect(
			classify(target({ type: 'bet', status: 'define', createdBy: OTHER }), { status: 'active' }),
		).toEqual(['status_change', 'edit_others_work'])
	})

	it('does not check an edit of its own work, a create-like write or an empty patch', () => {
		expect(classify(target(), { title: 'New', content: 'Body', metadata: { a: 1 } })).toEqual([])
		expect(classify(target({ createdBy: OTHER }), {})).toEqual([])
		expect(classify(target({ createdBy: OTHER }), undefined)).toEqual([])
	})

	it('does not check a person or a caller that is not an agent', () => {
		const theirs = target({ type: 'bet', status: 'define', createdBy: OTHER })
		expect(classify(theirs, { status: 'active' }, { actorType: 'human' })).toEqual([])
		expect(classify(theirs, undefined, { actorType: 'human', via: 'delete' })).toEqual([])
		expect(classify(theirs, { status: 'active' }, { actorType: undefined })).toEqual([])
	})
})

describe('holdAgentObjectWrite', () => {
	beforeEach(() => rungMock.mockReset())

	it('lets everything through while the rung answers Do, and asks nothing for an unchecked write', async () => {
		rungMock.mockResolvedValue('do' satisfies ObjectWriteRung)
		const checked = await holdAgentObjectWrite(db, {
			actorId: AGENT,
			actorType: 'agent',
			existing: target({ type: 'bet', status: 'define' }),
			via: 'update',
			patch: { status: 'active' },
		})
		expect(checked).toEqual({ held: false })
		expect(rungMock).toHaveBeenCalledTimes(1)

		rungMock.mockClear()
		const unchecked = await holdAgentObjectWrite(db, {
			actorId: AGENT,
			actorType: 'agent',
			existing: target(),
			via: 'update',
			patch: { title: 'Mine' },
		})
		expect(unchecked).toEqual({ held: false })
		expect(rungMock).not.toHaveBeenCalled()
	})

	it('describes the write to the rung with ids and kinds only', async () => {
		rungMock.mockResolvedValue('do')
		await holdAgentObjectWrite(db, {
			actorId: AGENT,
			actorType: 'agent',
			sessionId: 'session-1',
			existing: target({ type: 'bet', status: 'define' }),
			via: 'bulk_update',
			patch: { status: 'active', content: 'secret text' },
		})
		expect(rungMock).toHaveBeenCalledWith(db, {
			agentId: AGENT,
			workspaceId: 'workspace-1',
			objectId: 'object-1',
			objectType: 'bet',
			kinds: ['status_change'],
			fromStatus: 'define',
			toStatus: 'active',
			via: 'bulk_update',
			sessionId: 'session-1',
		})
	})

	it.each(['ask', 'check_then_do'] as const)('holds the write at %s', async (rung) => {
		rungMock.mockResolvedValue(rung)
		const hold = await holdAgentObjectWrite(db, {
			actorId: AGENT,
			actorType: 'agent',
			existing: target(),
			via: 'delete',
		})
		expect(hold).toMatchObject({ held: true, outcome: 'held' })
		expect(hold.held && hold.message).toContain('Nothing was written')
	})

	it.each(['off', 'read'] as const)('refuses the write at %s', async (rung) => {
		rungMock.mockResolvedValue(rung)
		const hold = await holdAgentObjectWrite(db, {
			actorId: AGENT,
			actorType: 'agent',
			existing: target(),
			via: 'delete',
		})
		expect(hold).toMatchObject({ held: true, outcome: 'refused' })
	})

	it('lets Do and tell through', async () => {
		rungMock.mockResolvedValue('do_and_tell')
		expect(
			await holdAgentObjectWrite(db, {
				actorId: AGENT,
				actorType: 'agent',
				existing: target(),
				via: 'delete',
			}),
		).toEqual({ held: false })
	})
})
