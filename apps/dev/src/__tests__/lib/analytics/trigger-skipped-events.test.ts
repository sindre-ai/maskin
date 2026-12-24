import { beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

import {
	resetTriggerSkippedForTest,
	trackTriggerSkipped,
} from '../../../lib/analytics/trigger-skipped-events'

beforeEach(() => {
	capturePosthogEventMock.mockClear()
	resetTriggerSkippedForTest()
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

	describe('plan_cap', () => {
		const capSkip = (over: { workspaceId?: string; periodEnd?: number | null } = {}) =>
			trackTriggerSkipped({
				workspaceId: 'ws-1',
				triggerId: 'trg-1',
				agentId: 'agent-1',
				triggerType: 'cron',
				reason: 'plan_cap',
				periodEnd: 1_000,
				...over,
			})

		it('sends the reason as a category, like the other skips', async () => {
			await capSkip()
			expect(capturePosthogEventMock).toHaveBeenCalledWith('trigger_skipped', 'agent-1', {
				workspace_id: 'ws-1',
				trigger_id: 'trg-1',
				agent_id: 'agent-1',
				trigger_type: 'cron',
				reason: 'plan_cap',
			})
		})

		it('sends once per workspace and period, however many triggers are refused', async () => {
			await capSkip()
			await capSkip()
			await trackTriggerSkipped({
				workspaceId: 'ws-1',
				triggerId: 'trg-2',
				agentId: 'agent-2',
				triggerType: 'event',
				reason: 'plan_cap',
				periodEnd: 1_000,
			})
			expect(capturePosthogEventMock).toHaveBeenCalledTimes(1)
		})

		it('sends again for the next period and for another workspace', async () => {
			await capSkip()
			await capSkip({ periodEnd: 2_000 })
			await capSkip({ workspaceId: 'ws-2' })
			expect(capturePosthogEventMock).toHaveBeenCalledTimes(3)
		})

		it('does not limit the other reasons', async () => {
			for (let i = 0; i < 2; i++) {
				await trackTriggerSkipped({
					workspaceId: 'ws-1',
					triggerId: 'trg-1',
					agentId: 'agent-1',
					triggerType: 'cron',
					reason: 'workspace_idle',
				})
			}
			expect(capturePosthogEventMock).toHaveBeenCalledTimes(2)
		})
	})
})
