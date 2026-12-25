import type { Database } from '@maskin/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const findCurrentApproval = vi.hoisted(() => vi.fn())
const hasDelivered = vi.hoisted(() => vi.fn(async () => false))
vi.mock('../../../../../lib/object-delivery', () => ({ findCurrentApproval, hasDelivered }))
const isAdmin = vi.hoisted(() => vi.fn(async () => true))
vi.mock('../../../../../lib/workspace-auth', () => ({ isWorkspaceHumanAdminOrOwner: isAdmin }))

import { checkAccessChangeApproval } from '../../../../../lib/integrations/providers/meta/access-change'

const draft = (metadata: Record<string, unknown>, content = 'Add Anna as a Page editor.') => ({
	id: 'obj-1',
	type: 'task',
	status: 'todo',
	content,
	metadata,
})

const dbWith = (row: unknown): Database =>
	({
		select: () => ({ from: () => ({ where: () => ({ limit: async () => (row ? [row] : []) }) }) }),
	}) as unknown as Database

const FILED = {
	kind: 'meta_access_change',
	action: 'page_role_assign',
	target: 'anna@example.dk',
	role: 'EDITOR',
	asset: 'Page 1',
}
const CHANGE = {
	action: 'page_role_assign',
	target: 'anna@example.dk',
	role: 'EDITOR',
	asset: 'Page 1',
}

const run = (row: unknown, change = CHANGE) =>
	checkAccessChangeApproval(dbWith(row), { workspaceId: 'ws', objectId: 'obj-1', change })

describe('checkAccessChangeApproval', () => {
	beforeEach(() => {
		findCurrentApproval.mockReset()
		findCurrentApproval.mockResolvedValue({ id: 7, actorId: 'person-1', createdAt: new Date() })
		hasDelivered.mockResolvedValue(false)
		isAdmin.mockResolvedValue(true)
	})

	it('allows the exact change an owner or admin approved', async () => {
		const res = await run(draft(FILED))
		expect(res).toMatchObject({ ok: true, approvalId: 7, approvedBy: 'person-1' })
		expect(isAdmin).toHaveBeenCalledWith(expect.anything(), 'person-1', 'ws')
	})

	it('refuses when nobody approved this text, whatever the caller is', async () => {
		findCurrentApproval.mockResolvedValue(null)
		expect(await run(draft(FILED))).toMatchObject({ ok: false, reason: 'NOT_APPROVED' })
	})

	it('refuses an approval from someone who is not a human owner or admin', async () => {
		isAdmin.mockResolvedValue(false)
		expect(await run(draft(FILED))).toMatchObject({ ok: false, reason: 'APPROVER_NOT_ADMIN' })
	})

	it('refuses when the call asks for something other than the approved change', async () => {
		for (const change of [
			{ ...CHANGE, role: 'ADMIN' },
			{ ...CHANGE, target: 'someone.else@example.dk' },
			{ ...CHANGE, action: 'page_role_remove' },
			{ ...CHANGE, asset: 'Page 2' },
		]) {
			expect(await run(draft(FILED), change)).toMatchObject({
				ok: false,
				reason: 'CHANGE_MISMATCH',
			})
		}
	})

	it('compares without caring about case or spaces', async () => {
		const res = await run(draft(FILED), { ...CHANGE, target: '  ANNA@example.dk ', role: 'editor' })
		expect(res.ok).toBe(true)
	})

	it('treats several tasks as one role whatever their order', async () => {
		const filed = { ...FILED, role: 'MODERATE, CREATE_CONTENT' }
		expect((await run(draft(filed), { ...CHANGE, role: 'CREATE_CONTENT,MODERATE' })).ok).toBe(true)
		expect(await run(draft(filed), { ...CHANGE, role: 'MODERATE' })).toMatchObject({
			ok: false,
			reason: 'CHANGE_MISMATCH',
		})
	})

	it('refuses a missing object, another kind of object, an incomplete draft and a used approval', async () => {
		expect(await run(null)).toMatchObject({ ok: false, reason: 'NO_OBJECT' })
		expect(await run(draft({ kind: 'email' }))).toMatchObject({ ok: false, reason: 'WRONG_KIND' })
		expect(await run(draft({ ...FILED, target: '' }))).toMatchObject({
			ok: false,
			reason: 'INCOMPLETE',
		})
		expect(await run(draft(FILED, '   '))).toMatchObject({ ok: false, reason: 'INCOMPLETE' })
		hasDelivered.mockResolvedValue(true)
		expect(await run(draft(FILED))).toMatchObject({ ok: false, reason: 'ALREADY_USED' })
	})

	it('tells the agent how to get the change approved', async () => {
		findCurrentApproval.mockResolvedValue(null)
		const res = await run(draft(FILED))
		expect(res.ok === false && res.message).toContain('meta_access_change')
	})
})
