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
	objectGuardPayload,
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

describe('guardEdit on an item or a flow', () => {
	const item = (metadata: unknown, objectType = 'task') => ({
		workspaceId: 'ws-1',
		metadata,
		objectType,
	})
	const runItem = (args: {
		caller: EditCaller
		entity: ReturnType<typeof item>
		operation?: EditOperation
		body?: Record<string, unknown>
	}) =>
		guardEdit(db, {
			kind: 'object',
			id: 'obj-1',
			operation: args.operation ?? 'update',
			caller: args.caller,
			entity: args.entity,
			payload: objectGuardPayload(args.body ?? {}),
			deferProposal: true,
		})

	it('keeps an agent edit of a locked item as a proposal, and says item in the refusal of a delete', async () => {
		expect(
			await runItem({ caller: agent, entity: item({ edit_locked: true }), body: { title: 'x' } }),
		).toEqual({ refusal: null, lockChangedTo: null, propose: true })
		const refused = await runItem({
			caller: agent,
			entity: item({ edit_locked: true }),
			operation: 'delete',
		})
		expect(refused).toMatchObject({ refusal: { status: 423 } })
		expect(JSON.stringify(refused)).toMatch(/This item is locked/)
	})

	it('reads the lock switch out of metadata, so an agent cannot set it', async () => {
		expect(
			await runItem({
				caller: agent,
				entity: item({}),
				body: { metadata: { edit_locked: true } },
			}),
		).toMatchObject({ refusal: { status: 403 } })
		expect(
			await runItem({
				caller: person,
				entity: item({}),
				body: { metadata: { edit_locked: true } },
			}),
		).toEqual({ refusal: null, lockChangedTo: true })
	})

	it('lets an agent write an unlocked item, and a person write a locked one', async () => {
		expect(await runItem({ caller: agent, entity: item({}), body: { title: 'x' } })).toEqual({
			refusal: null,
			lockChangedTo: null,
		})
		expect(
			await runItem({ caller: person, entity: item({ edit_locked: true }), body: { title: 'x' } }),
		).toEqual({ refusal: null, lockChangedTo: null })
	})
})

describe('objectGuardPayload', () => {
	it('lifts the lock switch out of metadata and leaves the rest of the body', () => {
		expect(objectGuardPayload({ title: 'x', metadata: { edit_locked: false, a: 1 } })).toEqual({
			title: 'x',
			metadata: { edit_locked: false, a: 1 },
			edit_locked: false,
		})
		expect(objectGuardPayload({ title: 'x' })).toEqual({ title: 'x' })
	})
})
