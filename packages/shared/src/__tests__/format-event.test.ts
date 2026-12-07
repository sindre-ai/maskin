import { describe, expect, it } from 'vitest'
import {
	type ActorRef,
	type EventLike,
	formatEventDescription,
	isErrorEvent,
} from '../events/format-event'

function buildEvent(overrides: Partial<EventLike> = {}): EventLike {
	return {
		action: 'created',
		entityType: 'bet',
		data: null,
		...overrides,
	}
}

function buildActor(overrides: Partial<ActorRef> = {}): ActorRef {
	return {
		id: 'actor-1',
		name: 'Test User',
		...overrides,
	}
}

function actorsMap(actors: ActorRef[]): Map<string, ActorRef> {
	return new Map(actors.map((a) => [a.id, a]))
}

describe('formatEventDescription', () => {
	it('returns "proposed bet" for created bet', () => {
		const event = buildEvent({ action: 'created', entityType: 'bet' })
		expect(formatEventDescription(event)).toBe('proposed bet')
	})

	it('returns "created {type}" for created non-bet', () => {
		const event = buildEvent({ action: 'created', entityType: 'insight' })
		expect(formatEventDescription(event)).toBe('created insight')
	})

	it('returns "updated {type}" when update event has no data', () => {
		const event = buildEvent({ action: 'updated', entityType: 'task' })
		expect(formatEventDescription(event)).toBe('updated task')
	})

	it('returns "deleted {type}"', () => {
		const event = buildEvent({ action: 'deleted', entityType: 'bet' })
		expect(formatEventDescription(event)).toBe('deleted bet')
	})

	it('returns "started session"', () => {
		const event = buildEvent({ action: 'session_created', entityType: 'session' })
		expect(formatEventDescription(event)).toBe('started session')
	})

	it('returns "is running session"', () => {
		const event = buildEvent({ action: 'session_running', entityType: 'session' })
		expect(formatEventDescription(event)).toBe('is running session')
	})

	it('returns "completed session"', () => {
		const event = buildEvent({ action: 'session_completed', entityType: 'session' })
		expect(formatEventDescription(event)).toBe('completed session')
	})

	it('returns "session failed"', () => {
		const event = buildEvent({ action: 'session_failed', entityType: 'session' })
		expect(formatEventDescription(event)).toBe('session failed')
	})

	it('returns "session timed out"', () => {
		const event = buildEvent({ action: 'session_timeout', entityType: 'session' })
		expect(formatEventDescription(event)).toBe('session timed out')
	})

	it('returns "stopped session"', () => {
		const event = buildEvent({ action: 'session_stopped', entityType: 'session' })
		expect(formatEventDescription(event)).toBe('stopped session')
	})

	it('returns "paused session"', () => {
		const event = buildEvent({ action: 'session_paused', entityType: 'session' })
		expect(formatEventDescription(event)).toBe('paused session')
	})

	it('returns "fired trigger"', () => {
		const event = buildEvent({ action: 'trigger_fired', entityType: 'trigger' })
		expect(formatEventDescription(event)).toBe('fired trigger')
	})

	it('says a skipped trigger run was skipped, and until when it is in backoff', () => {
		const plain = buildEvent({ action: 'trigger_skipped', entityType: 'trigger' })
		expect(formatEventDescription(plain)).toBe('skipped a run')
		const backoff = buildEvent({
			action: 'trigger_skipped',
			entityType: 'trigger',
			data: { backoff_until: '2026-01-05T08:30:00.000Z' },
		})
		expect(formatEventDescription(backoff)).toBe(
			'skipped a run, in backoff until 2026-01-05 08:30 UTC',
		)
	})

	it.each([
		['workspace_suppressed', 'skipped a run, workspace paused'],
		['idle', 'skipped a run, no human activity since the last run'],
		['scope_matched_nothing', 'skipped a run, scope matched nothing'],
		['already_claimed', 'skipped a run, already claimed by another process'],
		['registration_failed', 'skipped a run, schedule could not be registered'],
	])('says why a trigger run was skipped for %s', (reason, expected) => {
		const event = buildEvent({ action: 'trigger_skipped', entityType: 'trigger', data: { reason } })
		expect(formatEventDescription(event)).toBe(expected)
	})

	it('returns "verified {type}" for a verification stamp', () => {
		const event = buildEvent({ action: 'verified', entityType: 'knowledge' })
		expect(formatEventDescription(event)).toBe('verified knowledge')
	})

	it.each([
		['next_step_set', 'set the next step on this bet'],
		['next_step_updated', 'changed the next step on this bet'],
		['next_step_closed', 'closed the next step on this bet'],
	])('reads %s as "%s"', (action, expected) => {
		expect(formatEventDescription(buildEvent({ action, entityType: 'bet' }))).toBe(expected)
	})

	it('returns "unverified {type}" for a verification reversal', () => {
		const event = buildEvent({ action: 'unverified', entityType: 'knowledge' })
		expect(formatEventDescription(event)).toBe('unverified knowledge')
	})

	it('returns "undid a Knowledge Author write" for a knowledge_write_undone event', () => {
		const event = buildEvent({ action: 'knowledge_write_undone', entityType: 'knowledge' })
		expect(formatEventDescription(event)).toBe('undid a Knowledge Author write')
	})

	it('falls back to "updated {type}" when status_changed has no data', () => {
		const event = buildEvent({ action: 'status_changed', entityType: 'bet' })
		expect(formatEventDescription(event)).toBe('updated bet')
	})

	describe('object update diff', () => {
		it('formats status change with capitalized labels', () => {
			const event = buildEvent({
				action: 'status_changed',
				entityType: 'bet',
				data: {
					previous: { status: 'opportunity' },
					updated: { status: 'proposed' },
				},
			})

			expect(formatEventDescription(event)).toBe('changed status from Opportunity to Proposed')
		})

		it('formats multi-word status with title case', () => {
			const event = buildEvent({
				action: 'status_changed',
				entityType: 'task',
				data: {
					previous: { status: 'todo' },
					updated: { status: 'in_progress' },
				},
			})

			expect(formatEventDescription(event)).toBe('changed status from Todo to In Progress')
		})

		it('formats content update', () => {
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: {
					previous: { content: 'old body' },
					updated: { content: 'new body' },
				},
			})

			expect(formatEventDescription(event)).toBe('updated content')
		})

		it('formats title update with from/to quotes', () => {
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: {
					previous: { title: 'Old Title' },
					updated: { title: 'New Title' },
				},
			})

			expect(formatEventDescription(event)).toBe('changed title from "Old Title" to "New Title"')
		})

		it('formats title set when previous title was empty', () => {
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: {
					previous: { title: '' },
					updated: { title: 'Fresh Title' },
				},
			})

			expect(formatEventDescription(event)).toBe('set title to "Fresh Title"')
		})

		it('formats owner change using actor name lookup', () => {
			const alice = buildActor({ id: 'actor-alice', name: 'Alice' })
			const bob = buildActor({ id: 'actor-bob', name: 'Bob' })
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: {
					previous: { driver: 'actor-alice' },
					updated: { driver: 'actor-bob' },
				},
			})

			expect(formatEventDescription(event, { actorsById: actorsMap([alice, bob]) })).toBe(
				'changed driver from Alice to Bob',
			)
		})

		it('formats owner cleared as "no one"', () => {
			const alice = buildActor({ id: 'actor-alice', name: 'Alice' })
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: {
					previous: { driver: 'actor-alice' },
					updated: { driver: null },
				},
			})

			expect(formatEventDescription(event, { actorsById: actorsMap([alice]) })).toBe(
				'changed driver from Alice to no one',
			)
		})

		it('joins multiple clauses with " and "', () => {
			const event = buildEvent({
				action: 'status_changed',
				entityType: 'bet',
				data: {
					previous: { status: 'opportunity', content: 'old' },
					updated: { status: 'proposed', content: 'new' },
				},
			})

			expect(formatEventDescription(event)).toBe(
				'changed status from Opportunity to Proposed and updated content',
			)
		})

		it('emits one clause per changed metadata key', () => {
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: {
					previous: { metadata: { priority: 'low', estimate: 3 } },
					updated: { metadata: { priority: 'high', estimate: 3 } },
				},
			})

			expect(formatEventDescription(event)).toBe('updated custom field: priority')
		})

		it('collapses many metadata changes into a count', () => {
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: {
					previous: { metadata: { a: 1, b: 2, c: 3, d: 4 } },
					updated: { metadata: { a: 11, b: 22, c: 33, d: 44 } },
				},
			})

			expect(formatEventDescription(event)).toBe('updated 4 custom fields')
		})

		it('falls back to "updated {type}" when no tracked field changed', () => {
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: {
					previous: { status: 'opportunity', title: 'same' },
					updated: { status: 'opportunity', title: 'same' },
				},
			})

			expect(formatEventDescription(event)).toBe('updated bet')
		})
	})

	describe('object update diff — new {changes} shape', () => {
		it('formats status change from a single-element changes array', () => {
			const event = buildEvent({
				action: 'status_changed',
				entityType: 'bet',
				data: {
					changes: [{ field: 'status', old: 'opportunity', new: 'proposed' }],
				},
			})

			expect(formatEventDescription(event)).toBe('changed status from Opportunity to Proposed')
		})

		it('formats title change from a changes array', () => {
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: {
					changes: [{ field: 'title', old: 'Old Title', new: 'New Title' }],
				},
			})

			expect(formatEventDescription(event)).toBe('changed title from "Old Title" to "New Title"')
		})

		it('formats owner change from a changes array with actor lookup', () => {
			const alice = buildActor({ id: 'actor-alice', name: 'Alice' })
			const bob = buildActor({ id: 'actor-bob', name: 'Bob' })
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: {
					changes: [{ field: 'driver', old: 'actor-alice', new: 'actor-bob' }],
				},
			})

			expect(formatEventDescription(event, { actorsById: actorsMap([alice, bob]) })).toBe(
				'changed driver from Alice to Bob',
			)
		})

		it('renders multiple changes in the canonical status/driver/title/content order', () => {
			const alice = buildActor({ id: 'actor-alice', name: 'Alice' })
			const bob = buildActor({ id: 'actor-bob', name: 'Bob' })
			const event = buildEvent({
				action: 'status_changed',
				entityType: 'bet',
				data: {
					changes: [
						{ field: 'content', old: 'old', new: 'new' },
						{ field: 'status', old: 'opportunity', new: 'proposed' },
						{ field: 'driver', old: 'actor-alice', new: 'actor-bob' },
					],
				},
			})

			expect(formatEventDescription(event, { actorsById: actorsMap([alice, bob]) })).toBe(
				'changed status from Opportunity to Proposed, changed driver from Alice to Bob, and updated content',
			)
		})

		it('emits one metadata clause per changed sub-key when metadata is in changes', () => {
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: {
					changes: [
						{
							field: 'metadata',
							old: { priority: 'low', estimate: 3 },
							new: { priority: 'high', estimate: 3 },
						},
					],
				},
			})

			expect(formatEventDescription(event)).toBe('updated custom field: priority')
		})

		it('falls back to "updated {type}" when the changes array is empty', () => {
			const event = buildEvent({
				action: 'updated',
				entityType: 'bet',
				data: { changes: [] },
			})

			expect(formatEventDescription(event)).toBe('updated bet')
		})
	})
})

describe('isErrorEvent', () => {
	it('returns true for failed actions', () => {
		const event = buildEvent({ action: 'session_failed' })
		expect(isErrorEvent(event)).toBe(true)
	})

	it('returns true for timeout actions', () => {
		const event = buildEvent({ action: 'session_timeout' })
		expect(isErrorEvent(event)).toBe(true)
	})

	it('returns false for normal actions', () => {
		const event = buildEvent({ action: 'created' })
		expect(isErrorEvent(event)).toBe(false)
	})

	it('returns false for completed actions', () => {
		const event = buildEvent({ action: 'session_completed' })
		expect(isErrorEvent(event)).toBe(false)
	})
})
