import { describe, expect, it } from 'vitest'
import {
	INVITE_RESULT_CONVERSATION_KEY,
	resultConversationIdOf,
} from '../../lib/invite-result-chat'
import {
	SEND_TO_COLLEAGUE_LABEL,
	SEND_TO_COLLEAGUE_WARNING,
	cardText,
	chatClosingLine,
	sendToColleagueUrl,
} from '../../services/first-routine-result'

describe('first routine result text', () => {
	it('links the send page with the chat id and says who the colleague becomes', () => {
		process.env.APP_URL = 'https://app.example.com/'
		const url = sendToColleagueUrl('ws-1', 'chat-1')
		expect(url).toBe('https://app.example.com/ws-1/send-to-colleague?conversation=chat-1')
		const line = chatClosingLine(url)
		expect(line).toContain(`[${SEND_TO_COLLEAGUE_LABEL}](${url})`)
		expect(line).toContain(SEND_TO_COLLEAGUE_WARNING)
		expect(SEND_TO_COLLEAGUE_WARNING).toContain('viewer')
		expect(SEND_TO_COLLEAGUE_WARNING).toContain('whole workspace')
	})

	it('shortens a long result on the card and keeps the link and the warning', () => {
		const text = cardText('word '.repeat(200), 'https://x.test/p')
		expect(text.rationale.length).toBeLessThan(500)
		expect(text.rationale).toContain('…')
		expect(text.rationale).toContain('(https://x.test/p)')
		expect(text.rationale).toContain(SEND_TO_COLLEAGUE_WARNING)
		expect(text.headline.split(' ').length).toBeLessThanOrEqual(9)
	})
})

describe('resultConversationIdOf', () => {
	it('reads the chat an invite names, and nothing else', () => {
		expect(resultConversationIdOf({ [INVITE_RESULT_CONVERSATION_KEY]: 'abc' })).toBe('abc')
		expect(resultConversationIdOf({})).toBeNull()
		expect(resultConversationIdOf(null)).toBeNull()
		expect(resultConversationIdOf({ [INVITE_RESULT_CONVERSATION_KEY]: '' })).toBeNull()
		expect(resultConversationIdOf({ [INVITE_RESULT_CONVERSATION_KEY]: 7 })).toBeNull()
		expect(resultConversationIdOf('x')).toBeNull()
	})
})
