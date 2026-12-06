import { beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

import { trackTriggerSkipped } from '../../../lib/analytics/trigger-skipped-events'

beforeEach(() => {
	capturePosthogEventMock.mockClear()
})

describe('trackTriggerSkipped', () => {
	it('sends ids and a reason category, no text', async () => {
		await trackTriggerSkipped({
			workspaceId: 'ws-1',
			triggerId: 'trg-1',
			agentId: 'agent-1',
			triggerType: 'cron',
			reason: 'scope_matched_zero',
		})
		expect(capturePosthogEventMock).toHaveBeenCalledWith('trigger_skipped', 'agent-1', {
			workspace_id: 'ws-1',
			trigger_id: 'trg-1',
			agent_id: 'agent-1',
			trigger_type: 'cron',
			reason: 'scope_matched_zero',
		})
	})

	it('never throws when the capture fails', async () => {
		capturePosthogEventMock.mockRejectedValueOnce(new Error('posthog down'))
		await expect(
			trackTriggerSkipped({
				workspaceId: 'ws-1',
				triggerId: 'trg-1',
				agentId: 'agent-1',
				triggerType: 'cron',
				reason: 'workspace_idle',
			}),
		).resolves.toBeUndefined()
	})
})
