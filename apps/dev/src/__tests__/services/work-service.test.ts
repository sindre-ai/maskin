import { describe, expect, it } from 'vitest'
import {
	type StartSessionInput,
	workCauseFor,
	workDedupKeyFor,
} from '../../services/session-lifecycle'
import { claimKeysFor, readWorkItemsMode } from '../../services/work-service'

const base: StartSessionInput = {
	workspaceId: 'w',
	actorId: 'agent-1',
	callerKind: 'rest',
	initiatedFromObjectId: null,
}

describe('readWorkItemsMode', () => {
	it('reads shadow and enforce, and everything else as off', () => {
		expect(readWorkItemsMode({ work_items_mode: 'shadow' })).toBe('shadow')
		expect(readWorkItemsMode({ work_items_mode: 'enforce' })).toBe('enforce')
		expect(readWorkItemsMode({ work_items_mode: 'on' })).toBe('off')
		expect(readWorkItemsMode({})).toBe('off')
		expect(readWorkItemsMode(null)).toBe('off')
	})
})

describe('claimKeysFor', () => {
	it('keys on agent and object, sorted, one per covered object', () => {
		expect(
			claimKeysFor({
				assigneeActorId: 'a',
				claimObjectIds: ['o2', 'o1', 'o2'],
				dedupKey: 'k',
			}),
		).toEqual(['a:o1', 'a:o2'])
	})

	it('falls back to the trigger, then to the dedup key', () => {
		expect(
			claimKeysFor({ assigneeActorId: 'a', claimObjectIds: [], triggerId: 't', dedupKey: 'k' }),
		).toEqual(['a:trigger:t'])
		expect(claimKeysFor({ assigneeActorId: 'a', claimObjectIds: [], dedupKey: 'k' })).toEqual([
			'a:k',
		])
	})
})

describe('workCauseFor', () => {
	it('names the trigger kind first', () => {
		expect(workCauseFor({ ...base, triggerType: 'cron' }, 'trigger_cron')).toBe('trigger_cron')
		expect(workCauseFor({ ...base, triggerType: 'reminder' }, 'self_wakeup')).toBe(
			'trigger_reminder',
		)
		expect(workCauseFor({ ...base, triggerType: 'event' }, 'trigger_event')).toBe('trigger_event')
	})

	it('tells a person comment from an agent mention', () => {
		const input = { ...base, sourceCommentEventId: 5 }
		expect(workCauseFor(input, 'person')).toBe('human_comment')
		expect(workCauseFor(input, 'agent_request')).toBe('mention')
	})

	it('maps the rest to handoff, sla_stale or manual', () => {
		expect(workCauseFor(base, 'sweep')).toBe('sla_stale')
		expect(workCauseFor(base, 'driver_wake')).toBe('handoff')
		expect(workCauseFor(base, 'internal')).toBe('manual')
	})
})

describe('workDedupKeyFor', () => {
	it('shares a key only for the same delivery', () => {
		expect(workDedupKeyFor({ ...base, sourceCommentEventId: 9 })).toBe('comment:9:agent-1')
		expect(
			workDedupKeyFor({ ...base, triggerId: 't', triggerType: 'event', sourceEventId: 12 }),
		).toBe('trigger:t:event:12')
		expect(
			workDedupKeyFor(
				{ ...base, triggerId: 't', triggerType: 'cron' },
				new Date('2026-12-23T10:15:42Z'),
			),
		).toBe('cron:t:2026-12-23T10:15')
	})

	it('gives every other start a key of its own', () => {
		expect(workDedupKeyFor(base)).not.toBe(workDedupKeyFor(base))
		expect(workDedupKeyFor({ ...base, triggerId: 't', triggerType: 'event' })).toMatch(/^start:/)
	})
})
