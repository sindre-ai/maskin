import { beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

import { featureAreaForEvent } from '@maskin/shared'
import {
	trackAutoActionCancelled,
	trackAutoActionReleased,
	trackAutonomousActionUndone,
} from '../../../lib/analytics/auto-action-events'
import {
	__resetPosthogEventBudgetForTesting,
	admitPosthogEvent,
} from '../../../lib/analytics/event-budget'

const base = {
	workspaceId: 'ws-1',
	actorId: 'agent-1',
	actionKind: 'email_reply',
	ruleId: 'rule-1',
	tier: 'check_then_do' as const,
	actionId: 'act-1',
}

beforeEach(() => {
	capturePosthogEventMock.mockClear()
	__resetPosthogEventBudgetForTesting()
})

describe('trackAutoActionReleased', () => {
	it('sends exactly the ids, kind, tier and floor flag', async () => {
		await trackAutoActionReleased({ ...base, floor: false })
		expect(capturePosthogEventMock).toHaveBeenCalledWith('auto_action_released', 'agent-1', {
			workspace_id: 'ws-1',
			actor_id: 'agent-1',
			action_kind: 'email_reply',
			rule_id: 'rule-1',
			tier: 'check_then_do',
			action_id: 'act-1',
			floor: false,
		})
	})

	it('never throws when the capture fails', async () => {
		capturePosthogEventMock.mockRejectedValueOnce(new Error('network'))
		await expect(trackAutoActionReleased({ ...base, floor: false })).resolves.toBeUndefined()
	})
})

describe('trackAutoActionCancelled', () => {
	it.each(['wrong', 'changed_mind'] as const)('sends the %s reason', async (reason) => {
		await trackAutoActionCancelled({ ...base, reason })
		expect(capturePosthogEventMock).toHaveBeenCalledWith(
			'auto_action_cancelled',
			'agent-1',
			expect.objectContaining({ reason, action_id: 'act-1', rule_id: 'rule-1' }),
		)
	})

	it('never throws when the capture fails', async () => {
		capturePosthogEventMock.mockRejectedValueOnce(new Error('network'))
		await expect(trackAutoActionCancelled({ ...base, reason: 'wrong' })).resolves.toBeUndefined()
	})
})

describe('trackAutonomousActionUndone', () => {
	it.each(['cancel', 'put_back'] as const)('sends exactly the ids and %s as via', async (via) => {
		await trackAutonomousActionUndone({ ...base, via })
		expect(capturePosthogEventMock).toHaveBeenCalledWith('autonomous_action_undone', 'agent-1', {
			workspace_id: 'ws-1',
			actor_id: 'agent-1',
			action_kind: 'email_reply',
			rule_id: 'rule-1',
			tier: 'check_then_do',
			action_id: 'act-1',
			via,
		})
	})

	it('never throws when the capture fails', async () => {
		capturePosthogEventMock.mockRejectedValueOnce(new Error('network'))
		await expect(trackAutonomousActionUndone({ ...base, via: 'cancel' })).resolves.toBeUndefined()
	})
})

describe('event plumbing', () => {
	it('is never sampled or capped', () => {
		for (const name of [
			'auto_action_released',
			'auto_action_cancelled',
			'autonomous_action_undone',
			'push_sent',
			'sheet_line_answered',
		]) {
			expect(admitPosthogEvent(name)).toEqual({ send: true })
		}
	})

	it('has a product area', () => {
		expect(featureAreaForEvent('auto_action_released')).toBe('for_you')
		expect(featureAreaForEvent('auto_action_cancelled')).toBe('for_you')
		for (const name of ['autonomous_action_undone', 'push_sent', 'sheet_line_answered']) {
			expect(featureAreaForEvent(name)).toBe('for_you')
		}
	})
})
