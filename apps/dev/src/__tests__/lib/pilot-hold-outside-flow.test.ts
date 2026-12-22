import type { Database } from '@maskin/db'
import { describe, expect, it } from 'vitest'
import { holdOutsideFlow } from '../../lib/pilot-hold'

// The anchor lookup runs inside one transaction: execute() for the lock, then
// select().from().where().limit() for the session.
const dbReturning = (lookup: () => Promise<unknown>) => {
	const tx = {
		execute: async () => undefined,
		select: () => ({ from: () => ({ where: () => ({ limit: lookup }) }) }),
	}
	return {
		transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
	} as unknown as Database
}

const call = {
	workspaceId: 'ws-1',
	agentId: 'agent-1',
	sessionId: 'session-1',
	tool: 'linear__create_issue',
	args: { title: 'Fix login' },
}

describe('holdOutsideFlow: a call that cannot get a card is held, never let through', () => {
	it('holds a call that has no session, since there is nothing to link a task to', async () => {
		const res = await holdOutsideFlow(
			dbReturning(async () => []),
			{ ...call, sessionId: '' },
		)
		expect(res.held).toBe(true)
		expect(res).toMatchObject({ message: expect.stringContaining('no session to post a card for') })
	})

	it('holds a call when the session is not found', async () => {
		const res = await holdOutsideFlow(
			dbReturning(async () => []),
			call,
		)
		expect(res.held).toBe(true)
		expect(res).toMatchObject({ message: expect.stringContaining('no session to post a card for') })
	})

	it('holds a call, saying so, when the lookup fails', async () => {
		const res = await holdOutsideFlow(
			dbReturning(async () => {
				throw new Error('db down')
			}),
			call,
		)
		expect(res.held).toBe(true)
		expect(res).toMatchObject({ message: expect.stringContaining('could not be checked') })
	})

	it('uses the rule wording, not the pilot wording', async () => {
		const res = await holdOutsideFlow(
			dbReturning(async () => []),
			call,
		)
		expect(res).toMatchObject({
			message: expect.stringContaining('A rule in this workspace asks a person first'),
		})
		expect(JSON.stringify(res)).not.toContain('pilot')
	})
})
