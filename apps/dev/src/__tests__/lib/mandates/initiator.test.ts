import { describe, expect, it } from 'vitest'
import { classifyInitiator } from '../../../lib/mandates/initiator'

const none = { spawnedBySessionId: null, triggerType: null, spawnMessageActorType: null }

describe('classifyInitiator', () => {
	it('reads a session another session started as agent', () => {
		expect(classifyInitiator({ ...none, spawnedBySessionId: 's-1' })).toBe('agent')
	})

	it('reads a cron trigger as routine', () => {
		expect(classifyInitiator({ ...none, triggerType: 'cron' })).toBe('routine')
	})

	it('reads a chat message from a person as person, and from an agent as agent', () => {
		expect(classifyInitiator({ ...none, spawnMessageActorType: 'human' })).toBe('person')
		expect(classifyInitiator({ ...none, spawnMessageActorType: 'agent' })).toBe('agent')
	})

	it('never reads a gap as a person', () => {
		expect(classifyInitiator(none)).toBe('unknown')
		// An event trigger does not say who caused the event, so it is unknown too.
		expect(classifyInitiator({ ...none, triggerType: 'event' })).toBe('unknown')
		expect(classifyInitiator({ ...none, spawnMessageActorType: 'system' })).toBe('unknown')
	})

	it('lets a spawning session win over a trigger or a chat message', () => {
		expect(
			classifyInitiator({
				spawnedBySessionId: 's-1',
				triggerType: 'cron',
				spawnMessageActorType: 'human',
			}),
		).toBe('agent')
	})
})
