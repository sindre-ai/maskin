import { describe, expect, it } from 'vitest'
import { CHAT_ENDING_BLOCK } from '../../lib/chat-ending-rule'

describe('CHAT_ENDING_BLOCK', () => {
	it('names the three ending lines and the empty-line rule', () => {
		expect(CHAT_ENDING_BLOCK).toContain('Done:')
		expect(CHAT_ENDING_BLOCK).toContain('Doing now:')
		expect(CHAT_ENDING_BLOCK).toContain('Waiting on you:')
		expect(CHAT_ENDING_BLOCK).toContain('leave out any that is empty')
	})

	it('answers "what is next" from the lines, in English and Danish', () => {
		expect(CHAT_ENDING_BLOCK).toContain("what's next?")
		expect(CHAT_ENDING_BLOCK).toContain('næste skridt?')
	})

	it('holds a "send" sent before the drafts were shown instead of saying it did not count', () => {
		expect(CHAT_ENDING_BLOCK).toContain('send alle')
		expect(CHAT_ENDING_BLOCK).toContain('do not say the message did not count')
	})

	it('says a tap on Approve draft counts and a typed yes counts only as the newest message', () => {
		expect(CHAT_ENDING_BLOCK).toContain('A tap on Approve draft counts')
		expect(CHAT_ENDING_BLOCK).toContain("the person's newest message")
	})

	it('stays short, carries no em dash and no backticks, and ends with a blank line', () => {
		expect(CHAT_ENDING_BLOCK.length).toBeLessThan(1600)
		expect(CHAT_ENDING_BLOCK).not.toContain('—')
		expect(CHAT_ENDING_BLOCK).not.toContain('`')
		expect(CHAT_ENDING_BLOCK.endsWith('\n\n')).toBe(true)
	})
})
