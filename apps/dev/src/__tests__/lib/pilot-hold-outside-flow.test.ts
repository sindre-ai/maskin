import type { Database } from '@maskin/db'
import { describe, expect, it } from 'vitest'
import { holdOutsideFlow } from '../../lib/pilot-hold'

// The session lookup is the only query made before a card is posted: select().from().where().limit().
const dbReturning = (lookup: () => Promise<unknown>) =>
	({
		select: () => ({ from: () => ({ where: () => ({ limit: lookup }) }) }),
	}) as unknown as Database

const call = {
	workspaceId: 'ws-1',
	agentId: 'agent-1',
	sessionId: 'session-1',
	tool: 'linear__create_issue',
	args: { title: 'Fix login' },
}

describe('holdOutsideFlow: a call with nowhere to post a card is held, never let through', () => {
	it('holds a call that has no session', async () => {
		const res = await holdOutsideFlow(
			dbReturning(async () => []),
			{ ...call, sessionId: '' },
		)
		expect(res.held).toBe(true)
		expect(res).toMatchObject({ message: expect.stringContaining('no item to post a card on') })
	})

	it('holds a call when the session did not start from an item', async () => {
		const res = await holdOutsideFlow(
			dbReturning(async () => [{ anchor: null }]),
			call,
		)
		expect(res.held).toBe(true)
		expect(res).toMatchObject({ message: expect.stringContaining('no item to post a card on') })
	})

	it('holds a call when the session is not found', async () => {
		const res = await holdOutsideFlow(
			dbReturning(async () => []),
			call,
		)
		expect(res.held).toBe(true)
		expect(res).toMatchObject({ message: expect.stringContaining('no item to post a card on') })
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
