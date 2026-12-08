import { describe, expect, it } from 'vitest'
import { deriveReplyKey } from '../../../../../lib/integrations/providers/linkedin-unipile/operations'

describe('deriveReplyKey', () => {
	it('keeps the plain key for short ids, so in-flight claims still collide after deploy', () => {
		expect(deriveReplyKey('chat-1', 'in-1')).toBe('inbound:chat-1:in-1')
	})

	it('gives a long thread and message pair a key under the 128 limit', () => {
		const key = deriveReplyKey('t'.repeat(70), 'm'.repeat(130))
		expect(key.length).toBeLessThan(128)
		expect(key).toMatch(/^inbound:[0-9a-f]{64}$/)
	})

	it('gives the same key for the same pair on every call, and a different key for another message', () => {
		const thread = 't'.repeat(70)
		const message = 'm'.repeat(130)
		expect(deriveReplyKey(thread, message)).toBe(deriveReplyKey(thread, message))
		expect(deriveReplyKey(thread, message)).not.toBe(deriveReplyKey(thread, `${message}x`))
	})

	it('switches to the hash exactly where the plain key would reach the cap', () => {
		const thread = 'c'.repeat(10)
		// "inbound:" (8) + thread (10) + ":" (1) = 19, so a 108-char message makes 127.
		expect(deriveReplyKey(thread, 'm'.repeat(108))).toHaveLength(127)
		expect(deriveReplyKey(thread, 'm'.repeat(109))).toMatch(/^inbound:[0-9a-f]{64}$/)
	})
})
