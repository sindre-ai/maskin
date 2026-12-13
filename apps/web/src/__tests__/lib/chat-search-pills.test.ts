import {
	chatToken,
	composeChatQuery,
	splitChatQuery,
	withChatPill,
	withoutChatPill,
} from '@/lib/chat-search-pills'
import { describe, expect, it } from 'vitest'

describe('splitChatQuery', () => {
	it('turns a finished with: token into a pill and keeps the words', () => {
		expect(splitChatQuery('with:Strategist launch plan')).toEqual({
			pills: [{ operator: 'with', value: 'Strategist', raw: 'with:Strategist' }],
			text: 'launch plan',
		})
	})

	it('leaves a token still being typed in the words', () => {
		expect(splitChatQuery('with:Strat')).toEqual({ pills: [], text: 'with:Strat' })
	})

	it('reads quoted names and team: tokens, wherever they sit', () => {
		const { pills, text } = splitChatQuery('launch team:"Product Marketing" plan with:Ada ')
		expect(pills.map((p) => p.raw)).toEqual(['team:"Product Marketing"', 'with:Ada'])
		expect(text.replace(/\s+/g, ' ').trim()).toBe('launch plan')
	})

	it('leaves other operators alone', () => {
		expect(splitChatQuery('is:unread from:Ada ').pills).toEqual([])
	})
})

describe('compose and edit', () => {
	it('quotes a name with a space and keeps a space after finished tokens', () => {
		expect(chatToken('team', 'Product Marketing')).toBe('team:"Product Marketing"')
		expect(composeChatQuery([{ raw: 'with:Ada' }], '')).toBe('with:Ada ')
		expect(composeChatQuery([], 'plan')).toBe('plan')
	})

	it('adds a pill once and removes it without touching the words', () => {
		const added = withChatPill('plan', 'with', 'Ada')
		expect(added).toBe('with:Ada plan')
		expect(withChatPill(added, 'with', 'ada')).toBe(added)
		expect(withoutChatPill(added, 'with', 'Ada')).toBe('plan')
	})
})
