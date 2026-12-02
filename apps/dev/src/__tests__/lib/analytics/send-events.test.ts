import { beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

import { trackSendExecuted } from '../../../lib/analytics/send-events'

beforeEach(() => capturePosthogEventMock.mockClear())

describe('trackSendExecuted', () => {
	it('sends send_executed with exactly the workspace, actor, kind and approval flag', async () => {
		await trackSendExecuted({
			workspaceId: 'ws-1',
			actorId: 'agent-1',
			kind: 'slack',
			approved: true,
		})

		expect(capturePosthogEventMock).toHaveBeenCalledTimes(1)
		expect(capturePosthogEventMock).toHaveBeenCalledWith('send_executed', 'agent-1', {
			workspace_id: 'ws-1',
			actor_id: 'agent-1',
			send_kind: 'slack',
			approved: true,
		})
	})

	it('never throws when the capture fails', async () => {
		capturePosthogEventMock.mockRejectedValueOnce(new Error('network'))
		await expect(
			trackSendExecuted({
				workspaceId: 'ws-1',
				actorId: 'agent-1',
				kind: 'email',
				approved: false,
			}),
		).resolves.toBeUndefined()
	})
})
