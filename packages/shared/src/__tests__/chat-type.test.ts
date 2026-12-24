import { describe, expect, it } from 'vitest'
import { chatType } from '../chat-type'
import { conversationListQuerySchema } from '../schemas/conversations'

describe('chatType', () => {
	it('is topic for any chat with a subject, however many people are in it', () => {
		expect(chatType({ subjectType: 'object', subjectId: 'x', activeParticipantCount: 2 })).toBe(
			'topic',
		)
		expect(chatType({ subjectType: 'loop', subjectId: null, activeParticipantCount: 5 })).toBe(
			'topic',
		)
	})

	it('is direct with 2 or fewer active participants and no subject', () => {
		expect(chatType({ activeParticipantCount: 2 })).toBe('direct')
		expect(chatType({ activeParticipantCount: 1 })).toBe('direct')
	})

	it('is group with 3 or more active participants and no subject', () => {
		expect(chatType({ subjectType: null, subjectId: null, activeParticipantCount: 3 })).toBe(
			'group',
		)
	})
})

describe('conversationListQuerySchema team and type', () => {
	it('reads comma lists, trims, and drops blanks and repeats', () => {
		const parsed = conversationListQuerySchema.parse({
			team: ' Sales, ,Ops,Sales',
			type: 'direct,group',
		})
		expect(parsed.team).toEqual(['Sales', 'Ops'])
		expect(parsed.type).toEqual(['direct', 'group'])
	})

	it('leaves both unset when omitted', () => {
		const parsed = conversationListQuerySchema.parse({})
		expect(parsed.team).toBeUndefined()
		expect(parsed.type).toBeUndefined()
	})

	it('refuses a type it does not know', () => {
		expect(conversationListQuerySchema.safeParse({ type: 'direct,loud' }).success).toBe(false)
	})
})
