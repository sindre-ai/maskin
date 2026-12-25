import { describe, expect, it } from 'vitest'
import {
	isOutsideKind,
	originOfEvent,
	originOfNode,
	storedOrigin,
} from '../../../lib/mandates/origin'

describe('originOfEvent', () => {
	it('counts a status change on a workspace item as inside', () => {
		expect(originOfEvent({ action: 'status_changed', entityType: 'task' }).kind).toBe(
			'status_change',
		)
		expect(originOfEvent({ action: 'status_changed', entityType: 'bet' }).kind).toBe(
			'status_change',
		)
	})

	it('counts every other event as outside, including an outside service', () => {
		expect(originOfEvent({ action: 'created', entityType: 'slack.message' }).kind).toBe('outside')
		expect(originOfEvent({ action: 'commented', entityType: 'task' }).kind).toBe('outside')
		expect(originOfEvent({ action: 'status_changed', entityType: 'slack.message' }).kind).toBe(
			'outside',
		)
		expect(originOfEvent({ action: 'received', entityType: 'gmail.message' }).kind).toBe('outside')
	})

	it('keeps the event action and entity type, never anything else', () => {
		expect(originOfEvent({ action: 'created', entityType: 'webhook', actorType: 'agent' })).toEqual(
			{
				kind: 'outside',
				eventAction: 'created',
				eventEntityType: 'webhook',
				eventActorType: 'agent',
			},
		)
	})
})

describe('originOfNode', () => {
	const base = {
		config: {},
		triggerType: null,
		spawnedBySessionId: null,
		initiator: 'unknown' as const,
	}

	it('reads a cron trigger as a schedule', () => {
		expect(originOfNode({ ...base, triggerType: 'cron' })).toBe('schedule')
	})

	it('flags an unknown trigger type as outside: it fails closed', () => {
		expect(originOfNode({ ...base, triggerType: 'webhook_v9' })).toBe('outside')
		expect(originOfNode({ ...base, triggerType: 'reminder' })).toBe('outside')
	})

	it('does not flag an @mention handoff: it has no trigger, so it takes its starter or its person', () => {
		// An agent's mention starts a session that records the commenting session as its starter.
		expect(originOfNode({ ...base, spawnedBySessionId: 'starter-session' })).toBe('agent')
		// A person's mention has no starter session and a human creator.
		expect(originOfNode({ ...base, createdByType: 'human' })).toBe('person')
	})

	it('flags an event trigger with no stored origin as outside', () => {
		expect(originOfNode({ ...base, triggerType: 'event' })).toBe('outside')
	})

	it('trusts the stored origin of an event trigger', () => {
		expect(
			originOfNode({
				...base,
				triggerType: 'event',
				config: { origin: { kind: 'status_change' } },
			}),
		).toBe('status_change')
	})

	it('reads a started session as an agent handoff, to inherit its starter', () => {
		expect(originOfNode({ ...base, spawnedBySessionId: 'abc' })).toBe('agent')
	})

	it('reads a person and a routine from the initiator, and anything else as unknown', () => {
		expect(originOfNode({ ...base, initiator: 'person' })).toBe('person')
		expect(originOfNode({ ...base, initiator: 'routine' })).toBe('schedule')
		expect(originOfNode({ ...base, initiator: 'unknown' })).toBe('unknown')
	})
})

describe('isOutsideKind and storedOrigin', () => {
	it('counts outside and unknown as outside', () => {
		expect(isOutsideKind('outside')).toBe(true)
		expect(isOutsideKind('unknown')).toBe(true)
		expect(isOutsideKind('person')).toBe(false)
		expect(isOutsideKind('schedule')).toBe(false)
		expect(isOutsideKind('status_change')).toBe(false)
		expect(isOutsideKind('agent')).toBe(false)
	})

	it('ignores a stored origin that is not one', () => {
		expect(storedOrigin({ origin: { kind: 'friendly' } })).toBeNull()
		expect(storedOrigin({ origin: 'x' })).toBeNull()
		expect(storedOrigin(null)).toBeNull()
		expect(storedOrigin({ origin: { kind: 'outside' } })).toEqual({ kind: 'outside' })
	})
})
