import { beforeEach, describe, expect, it, vi } from 'vitest'

const recordEvent = vi.fn()
vi.mock('../../lib/events/record-event', () => ({
	recordEvent: (...a: unknown[]) => recordEvent(...a),
}))

import type { Database } from '@maskin/db'
import { type StartCallDeps, startCall } from '../../lib/start-call'

const base = {
	task_id: '11111111-1111-4111-8111-111111111111',
	from: '+4570000000',
	to: '+4512345678',
	connection_id: 'conn-1',
	assistant_id: 'assistant-1',
}
const params = (input: Record<string, unknown>) => ({
	workspaceId: '22222222-2222-4222-8222-222222222222',
	actorId: '33333333-3333-4333-8333-333333333333',
	input: { ...base, ...input },
})

/** A db whose task lookup returns `rows`. */
const dbWith = (rows: unknown[]) =>
	({
		select: () => ({ from: () => ({ where: () => ({ limit: async () => rows }) }) }),
	}) as unknown as Database

const fakeDeps = (over: Partial<StartCallDeps> = {}): StartCallDeps => ({
	now: () => new Date('2027-01-05T08:00:00Z'),
	readKey: vi.fn(async () => 'key'),
	placeAiCall: vi.fn(async () => ({ callSid: 'v3:abc', status: 'queued' })),
	...over,
})

beforeEach(() => recordEvent.mockReset())

describe('startCall', () => {
	it('refuses a call task dated inside 24 Dec to 3 Jan, and touches nothing else', async () => {
		for (const scheduled_for of ['2026-12-24', '2026-12-30', '2027-01-03']) {
			const deps = fakeDeps()
			const result = await startCall(
				dbWith([{ id: base.task_id }]),
				params({ scheduled_for }),
				deps,
			)
			expect(result).toMatchObject({ ok: false, kind: 'no_call_day' })
			expect(deps.readKey).not.toHaveBeenCalled()
			expect(deps.placeAiCall).not.toHaveBeenCalled()
		}
		expect(recordEvent).toHaveBeenCalledTimes(3)
		expect(recordEvent.mock.calls[0]?.[1]).toMatchObject({ action: 'call_refused' })
	})

	it('refuses when the dial happens on a no-call day even if the task is dated later', async () => {
		const deps = fakeDeps({ now: () => new Date('2026-12-24T07:31:00Z') })
		const result = await startCall(
			dbWith([{ id: base.task_id }]),
			params({ scheduled_for: '2027-01-05' }),
			deps,
		)
		expect(result).toMatchObject({ ok: false, kind: 'no_call_day' })
		expect(deps.placeAiCall).not.toHaveBeenCalled()
	})

	it('places the call for a task dated outside the list', async () => {
		const deps = fakeDeps()
		const result = await startCall(
			dbWith([{ id: base.task_id }]),
			params({ scheduled_for: '2027-01-05' }),
			deps,
		)
		expect(result).toEqual({ ok: true, call: { callSid: 'v3:abc', status: 'queued' } })
		expect(deps.placeAiCall).toHaveBeenCalledWith('key', {
			connectionId: 'conn-1',
			from: '+4570000000',
			to: '+4512345678',
			assistantId: 'assistant-1',
		})
		const event = recordEvent.mock.calls[0]?.[1]
		expect(event).toMatchObject({ action: 'call_started', entityId: base.task_id })
		expect(JSON.stringify(event)).not.toContain('+4512345678')
	})

	it('says so when the task is not in the workspace', async () => {
		const deps = fakeDeps()
		const result = await startCall(dbWith([]), params({}), deps)
		expect(result).toEqual({ ok: false, kind: 'task_not_found' })
		expect(deps.placeAiCall).not.toHaveBeenCalled()
	})

	it('does not call when there is no Telnyx key', async () => {
		const deps = fakeDeps({ readKey: vi.fn(async () => null) })
		const result = await startCall(dbWith([{ id: base.task_id }]), params({}), deps)
		expect(result).toEqual({ ok: false, kind: 'no_key' })
		expect(deps.placeAiCall).not.toHaveBeenCalled()
	})
})
