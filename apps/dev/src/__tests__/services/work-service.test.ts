import { describe, expect, it } from 'vitest'
import {
	type StartSessionInput,
	workCauseFor,
	workDedupKeyFor,
} from '../../services/session-lifecycle'
import {
	MAX_PENDING_PROMPT_CHARS,
	type PendingCause,
	buildPendingCause,
	claimKeysFor,
	mergeKeptPrompts,
	readWorkItemsMode,
} from '../../services/work-service'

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

	it('adds the trigger to the key only when the trigger is on dedup_scope trigger', () => {
		const input = {
			assigneeActorId: 'a',
			claimObjectIds: ['o2', 'o1'],
			triggerId: 't',
			dedupKey: 'k',
		}
		expect(claimKeysFor({ ...input, dedupScope: 'trigger' })).toEqual(['a:o1:t', 'a:o2:t'])
		expect(claimKeysFor({ ...input, dedupScope: null })).toEqual(['a:o1', 'a:o2'])
		expect(claimKeysFor(input)).toEqual(['a:o1', 'a:o2'])
		// Scope trigger with no trigger id (a mention) keeps the agent and object key.
		expect(
			claimKeysFor({
				assigneeActorId: 'a',
				claimObjectIds: ['o1'],
				dedupKey: 'k',
				dedupScope: 'trigger',
			}),
		).toEqual(['a:o1'])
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

describe('workDedupKeyFor, retries and follow-ups', () => {
	it('gives a retry a key of its own, so it is not read as a replay of the first start', () => {
		const input = { ...base, sourceCommentEventId: 9, retryOf: 's-1' }
		expect(workDedupKeyFor(input)).toMatch(/^start:/)
	})

	it('keys a follow-up start on the follow-up item', () => {
		expect(workDedupKeyFor({ ...base, existingWorkItemId: 'wi-1', sourceCommentEventId: 9 })).toBe(
			'followup-run:wi-1',
		)
	})
})

describe('buildPendingCause', () => {
	it('stores what the start said, capped, and the objects it covers beyond its own', () => {
		const cause = buildPendingCause(
			{
				workspaceId: 'w',
				assigneeActorId: 'a',
				objectId: 'o1',
				claimObjectIds: ['o1', 'o2'],
				cause: 'mention',
				dedupKey: 'k',
				triggerId: 't',
				sourceCommentEventId: 7,
				callerKind: 'trigger',
				actionPrompt: 'x'.repeat(MAX_PENDING_PROMPT_CHARS + 50),
				createdBy: 'person-1',
			},
			new Date('2026-12-24T10:00:00Z'),
		)
		expect(cause).toMatchObject({
			cause: 'mention',
			at: '2026-12-24T10:00:00.000Z',
			trigger_id: 't',
			comment_event_id: 7,
			caller_kind: 'trigger',
			created_by: 'person-1',
			covers_object_ids: ['o2'],
		})
		expect(cause.prompt).toHaveLength(MAX_PENDING_PROMPT_CHARS)
	})
})

describe('mergeKeptPrompts', () => {
	const kept = (prompt: string, at: string): PendingCause => ({
		cause: 'human_comment',
		at,
		prompt,
		trigger_id: null,
		trigger_type: null,
		trigger_source: null,
		comment_event_id: null,
		source_event_id: null,
		caller_kind: null,
		created_by: null,
		covers_object_ids: [],
	})

	it('passes a single kept start through as it was', () => {
		expect(mergeKeptPrompts([kept('only', '2026-12-24T10:00:00Z')])).toBe('only')
	})

	it('lists every kept start in the order it arrived', () => {
		const merged = mergeKeptPrompts([
			kept('first', '2026-12-24T10:00:00Z'),
			kept('second', '2026-12-24T10:01:00Z'),
			kept('third', '2026-12-24T10:02:00Z'),
		])
		expect(merged).toContain('3 starts')
		expect(merged.indexOf('first')).toBeLessThan(merged.indexOf('second'))
		expect(merged.indexOf('second')).toBeLessThan(merged.indexOf('third'))
	})
})
