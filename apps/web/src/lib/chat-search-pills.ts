// The Chats list keeps one search string, and the server reads the operators in it. Two of them,
// with: and team:, are shown as pills once they are finished (followed by a space), so picking a
// person from the @ menu and typing "with:Strategist " end up the same. Pure functions, so the
// field can split the string into pills and words and put it back together.

export type ChatPillOperator = 'with' | 'team'

export interface ChatQueryPill {
	operator: ChatPillOperator
	/** The name, without quotes. */
	value: string
	/** The token as the server reads it: with:"Product Marketing". */
	raw: string
}

const FINISHED = /(^|\s)(with|team):("[^"]*"|[^\s"]+)(?=\s)/gi

export function chatToken(operator: ChatPillOperator, value: string): string {
	return /\s/.test(value) ? `${operator}:"${value}"` : `${operator}:${value}`
}

/** The finished with: and team: tokens as pills, and the rest of the string as the words. */
export function splitChatQuery(query: string): { pills: ChatQueryPill[]; text: string } {
	const pills: ChatQueryPill[] = []
	const text = query
		.replace(FINISHED, (_all, lead: string, op: string, value: string) => {
			const operator = op.toLowerCase() as ChatPillOperator
			const clean = value.replace(/^"|"$/g, '')
			if (clean) pills.push({ operator, value: clean, raw: chatToken(operator, clean) })
			return lead
		})
		.replace(/^\s+/, '')
	return { pills, text }
}

/** The pills and the words back into one string. Finished tokens always keep a space after them. */
export function composeChatQuery(pills: Pick<ChatQueryPill, 'raw'>[], text: string): string {
	if (pills.length === 0) return text
	return `${pills.map((p) => p.raw).join(' ')} ${text}`
}

/** The string without the one pill. */
export function withoutChatPill(query: string, operator: ChatPillOperator, value: string): string {
	const { pills, text } = splitChatQuery(query)
	const keep = pills.filter(
		(p) => !(p.operator === operator && p.value.toLowerCase() === value.toLowerCase()),
	)
	return composeChatQuery(keep, text)
}

/** The string with the pill added, unless it is there already. */
export function withChatPill(query: string, operator: ChatPillOperator, value: string): string {
	const { pills, text } = splitChatQuery(query)
	if (pills.some((p) => p.operator === operator && p.value.toLowerCase() === value.toLowerCase())) {
		return query
	}
	return composeChatQuery([...pills, { raw: chatToken(operator, value) }], text)
}
