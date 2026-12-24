import { beforeEach, describe, expect, it, vi } from 'vitest'

const { writeAllowedMock } = vi.hoisted(() => ({ writeAllowedMock: vi.fn() }))
vi.mock('../../lib/analytics/edit-lock-events', () => ({
	trackLockWriteAllowed: writeAllowedMock,
	trackLockSet: vi.fn(),
}))

import {
	ALLOWED_WHILE_LOCKED,
	type EditCaller,
	type EditOperation,
	guardEdit,
	isEditLocked,
} from '../../lib/edit-lock'

const db = {} as never
const person: EditCaller = { actorId: 'person-1', actorType: 'human' }
const agent: EditCaller = { actorId: 'agent-1', actorType: 'agent' }

const locked = { workspaceId: 'ws-1', metadata: { edit_locked: true, other: 1 } }
const unlocked = { workspaceId: 'ws-1', metadata: { other: 1 } }

function run(args: {
	caller: EditCaller
	entity: { workspaceId: string | null; metadata: unknown }
	operation?: EditOperation
	payload?: Record<string, unknown>
	allowedWhileLocked?: ReadonlySet<EditOperation>
}) {
	return guardEdit(db, {
		kind: 'trigger',
		id: 'trg-1',
		operation: 'update',
		...args,
	})
}

beforeEach(() => writeAllowedMock.mockClear())

describe('isEditLocked', () => {
	it('is true only for a literal true', () => {
		expect(isEditLocked({ edit_locked: true })).toBe(true)
		expect(isEditLocked({ edit_locked: 'true' })).toBe(false)
		expect(isEditLocked({ edit_locked: false })).toBe(false)
		expect(isEditLocked({})).toBe(false)
		expect(isEditLocked(null)).toBe(false)
		expect(isEditLocked(undefined)).toBe(false)
	})
})

describe('guardEdit', () => {
	it('lets a person change a locked item', async () => {
		expect(await run({ caller: person, entity: locked, payload: { name: 'x' } })).toEqual({
			refusal: null,
			lockChangedTo: null,
		})
	})

	it('refuses an agent on a locked item with 423 and a message that says do not retry', async () => {
		const out = await run({ caller: agent, entity: locked, payload: { name: 'x' } })

		expect(out.refusal?.status).toBe(423)
		expect(out.refusal?.body.error.code).toBe('LOCKED')
		expect(out.refusal?.body.error.message).toMatch(/locked/i)
		expect(out.refusal?.body.error.message).toMatch(/person/i)
		expect(out.refusal?.body.error.message).toMatch(/do not retry/i)
	})

	it.each([
		'delete',
		'pause',
		'enable',
		'reset',
		'skill_file_write',
		'skill_file_delete',
		'skill_attach',
		'skill_detach',
	] as EditOperation[])('refuses an agent on a locked item for %s', async (operation) => {
		const out = await run({ caller: agent, entity: locked, operation })
		expect(out.refusal?.status).toBe(423)
	})

	it('treats anything that is not a person as an agent', async () => {
		const out = await run({
			caller: { actorId: 's', actorType: 'system' },
			entity: locked,
			payload: { name: 'x' },
		})
		expect(out.refusal?.status).toBe(423)
	})

	it('leaves an unlocked item exactly as before for an agent', async () => {
		expect(await run({ caller: agent, entity: unlocked, payload: { name: 'x' } })).toEqual({
			refusal: null,
			lockChangedTo: null,
		})
		expect(await run({ caller: agent, entity: unlocked, operation: 'delete' })).toEqual({
			refusal: null,
			lockChangedTo: null,
		})
		expect(await run({ caller: agent, entity: { workspaceId: null, metadata: null } })).toEqual({
			refusal: null,
			lockChangedTo: null,
		})
	})

	it('refuses an agent that would turn the lock on, even on an unlocked item', async () => {
		const out = await run({ caller: agent, entity: unlocked, payload: { edit_locked: true } })
		expect(out.refusal?.status).toBe(403)
		expect(out.refusal?.body.error.message).toMatch(/only a person/i)
	})

	it('refuses an agent that would turn the lock off', async () => {
		const out = await run({ caller: agent, entity: locked, payload: { edit_locked: false } })
		expect(out.refusal?.status).toBe(403)
	})

	it('does not count an agent sending the stored lock value as a lock change', async () => {
		const out = await run({
			caller: agent,
			entity: unlocked,
			payload: { edit_locked: false, name: 'x' },
		})
		expect(out).toEqual({ refusal: null, lockChangedTo: null })
	})

	it('reports the new value when a person turns the lock on or off', async () => {
		expect(await run({ caller: person, entity: unlocked, payload: { edit_locked: true } })).toEqual(
			{
				refusal: null,
				lockChangedTo: true,
			},
		)
		expect(await run({ caller: person, entity: locked, payload: { edit_locked: false } })).toEqual({
			refusal: null,
			lockChangedTo: false,
		})
	})

	it('reports no change when a person re-sends the stored value', async () => {
		const out = await run({ caller: person, entity: locked, payload: { edit_locked: true } })
		expect(out).toEqual({ refusal: null, lockChangedTo: null })
	})

	it('only reads edit_locked from an update, never from a delete', async () => {
		const out = await run({
			caller: person,
			entity: unlocked,
			operation: 'delete',
			payload: { edit_locked: true },
		})
		expect(out).toEqual({ refusal: null, lockChangedTo: null })
	})

	describe('agent_lock_write_allowed', () => {
		it('lets nothing through while locked: the allow list is empty', () => {
			expect(ALLOWED_WHILE_LOCKED.size).toBe(0)
		})

		it('is never sent for a refusal, a person or an unlocked item', async () => {
			await run({ caller: agent, entity: locked, payload: { name: 'x' } })
			await run({ caller: person, entity: locked, payload: { name: 'x' } })
			await run({ caller: agent, entity: unlocked, payload: { name: 'x' } })
			expect(writeAllowedMock).not.toHaveBeenCalled()
		})

		it('is sent on the pass-through branch: locked item, agent caller, operation allowed', async () => {
			const out = await run({
				caller: agent,
				entity: locked,
				operation: 'pause',
				allowedWhileLocked: new Set<EditOperation>(['pause']),
			})

			expect(out.refusal).toBeNull()
			expect(writeAllowedMock).toHaveBeenCalledOnce()
			expect(writeAllowedMock).toHaveBeenCalledWith({
				workspaceId: 'ws-1',
				actorId: 'agent-1',
				kind: 'trigger',
				entityId: 'trg-1',
			})
		})

		it('uses the caller workspace when the row has none, as an agent row has not', async () => {
			await run({
				caller: { ...agent, workspaceId: 'ws-9' },
				entity: { workspaceId: null, metadata: { edit_locked: true } },
				operation: 'pause',
				allowedWhileLocked: new Set<EditOperation>(['pause']),
			})
			expect(writeAllowedMock.mock.calls[0][0].workspaceId).toBe('ws-9')
		})
	})
})
