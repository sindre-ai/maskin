import type { MessageResponse } from '@/lib/api'
import { isFailedReply } from '@/lib/failed-turns'
import { formatQuestionsAsMarkdown } from '@maskin/shared'

/** One row of the chat: a message, and the ask card (another message) that sits right under its words. */
export interface DockedRow {
	message: MessageResponse
	/** The agent's question card, drawn under `message` with no header of its own. */
	card?: MessageResponse
}

type Pairable = Pick<
	MessageResponse,
	| 'id'
	| 'actorId'
	| 'actorType'
	| 'kind'
	| 'content'
	| 'metadata'
	| 'sessionId'
	| 'threadRootId'
	| 'deletedAt'
>

/**
 * An agent's plain ask card: a question with no words of its own. The server posts the question's
 * markdown twin as the content, which the card replaces, so a twin counts as no words. A helper's
 * question is drawn by its own card and never docks.
 */
function isBareAskCard(m: Pairable): boolean {
	const question = m.metadata?.question
	if (m.actorType !== 'agent' || m.kind !== 'message' || !question) return false
	if (question.reply_to_session) return false
	const words = m.content.trim()
	return words.length === 0 || m.content === formatQuestionsAsMarkdown(question.questions)
}

/** An agent's written reply: words, and no card or request of any kind riding on it. */
function isPlainReply(m: Pairable): boolean {
	if (m.actorType !== 'agent' || m.kind !== 'message' || m.deletedAt) return false
	if (m.content.trim().length === 0) return false
	const meta = m.metadata
	if (meta) {
		if (
			meta.question ||
			meta.integration_connect ||
			meta.keychain_request ||
			meta.keychain_access_request ||
			meta.integration_access_request ||
			meta.mcp_server_request ||
			meta.computer_request ||
			meta.suggested_steps ||
			meta.needed_tools ||
			meta.helper_return ||
			meta.hidden_from_chat ||
			meta.source === 'voice'
		) {
			return false
		}
	}
	return !isFailedReply(m as MessageResponse)
}

/**
 * Puts an agent's words first and its question card right under them, as one row.
 *
 * The card is posted the moment the agent calls the question tool and the reply when its turn
 * ends, so the card lands first. A card and a reply go together when they are the same agent, the
 * same session, and sit next to each other in the chat with nothing between them (`timeline` is
 * the whole chat order, so a hidden nudge or the person's answer between them keeps them apart).
 * They go together in either order. A card with no reply next to it is its own row, as before.
 *
 * Each pair is found from the loaded messages only. A card whose reply sits on a page that has not
 * loaded yet (or the reverse) stands alone until both are in, then joins.
 */
export function dockAskCards(
	visible: readonly MessageResponse[],
	timeline: readonly MessageResponse[],
): DockedRow[] {
	const nextInTimeline = new Map<number, MessageResponse>()
	for (let i = 0; i < timeline.length - 1; i++) {
		nextInTimeline.set(timeline[i].id, timeline[i + 1])
	}
	const rows: DockedRow[] = []
	for (let i = 0; i < visible.length; i++) {
		const current = visible[i]
		const next = visible[i + 1]
		const adjacent = next !== undefined && nextInTimeline.get(current.id)?.id === next.id
		const sameTurn =
			adjacent &&
			current.actorId === next.actorId &&
			current.sessionId != null &&
			current.sessionId === next.sessionId &&
			(current.threadRootId ?? null) === (next.threadRootId ?? null)
		if (sameTurn && isBareAskCard(current) && isPlainReply(next)) {
			rows.push({ message: next, card: current })
			i++
		} else if (sameTurn && isPlainReply(current) && isBareAskCard(next)) {
			rows.push({ message: current, card: next })
			i++
		} else {
			rows.push({ message: current })
		}
	}
	return rows
}
