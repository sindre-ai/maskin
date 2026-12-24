import { beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

import { trackCapNoticeSent } from '../../../lib/analytics/cap-notice-events'

beforeEach(() => {
	capturePosthogEventMock.mockClear()
})

describe('trackCapNoticeSent', () => {
	it('sends the workspace, the channel and the plan, nothing else', async () => {
		await trackCapNoticeSent({ workspaceId: 'ws-1', plan: 'pro' })

		expect(capturePosthogEventMock).toHaveBeenCalledWith('cap_notice_sent', 'ws-1', {
			workspace_id: 'ws-1',
			channel: 'email',
			plan: 'pro',
		})
	})

	it('never throws when the capture fails', async () => {
		capturePosthogEventMock.mockRejectedValueOnce(new Error('posthog down'))

		await expect(
			trackCapNoticeSent({ workspaceId: 'ws-1', plan: 'trial' }),
		).resolves.toBeUndefined()
	})
})
