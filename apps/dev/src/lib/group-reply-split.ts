/**
 * Group chat replies: a short answer in the chat, the detail in a thread under it.
 *
 * Pure text rule, no model call, so it holds even when an agent ignores the prompt.
 * Returns null when the reply should be posted as one message.
 */

/** A reply this long or shorter is posted as one message. */
export const GROUP_REPLY_MAX_INLINE = 600

/** The head keeps at most this many sentences of the first paragraph. */
const MAX_HEAD_SENTENCES = 3

/** A full stop after one of these does not end a sentence. */
const ABBREVIATION_BEFORE_STOP = /(?:\b(?:e\.g|i\.e|vs|etc|approx|incl|cf|no|dr|mr|ms)|\b[a-z])\.$/i

export type GroupReplySplit = { head: string; rest: string }

/** Offsets just past the end of each sentence in a paragraph. */
function sentenceEnds(paragraph: string): number[] {
	const ends: number[] = []
	const stop = /[.!?]+(?=\s|$)/g
	for (let m = stop.exec(paragraph); m !== null; m = stop.exec(paragraph)) {
		const end = m.index + m[0].length
		if (ABBREVIATION_BEFORE_STOP.test(paragraph.slice(0, end))) continue
		ends.push(end)
	}
	return ends
}

export function splitGroupReply(content: string): GroupReplySplit | null {
	if (content.length <= GROUP_REPLY_MAX_INLINE) return null

	const text = content.trimStart()
	const blank = /\n[ \t]*\n/.exec(text)
	const firstParagraph = blank ? text.slice(0, blank.index) : text
	const afterParagraph = blank ? text.slice(blank.index + blank[0].length) : ''

	// A code block or list opening the reply cannot be cut safely.
	if ((firstParagraph.match(/```/g) ?? []).length % 2 === 1) return null

	let head = firstParagraph
	let carry = ''
	const ends = sentenceEnds(firstParagraph)
	// Text after the last sentence end (no closing stop) counts as one more sentence.
	const trailing = firstParagraph.slice(ends.at(-1) ?? 0).trim().length > 0
	if (ends.length >= MAX_HEAD_SENTENCES && ends.length + (trailing ? 1 : 0) > MAX_HEAD_SENTENCES) {
		const cut = ends[MAX_HEAD_SENTENCES - 1] as number
		head = firstParagraph.slice(0, cut)
		carry = firstParagraph.slice(cut)
	} else if (!blank && ends.length === 0) {
		// No blank line and no sentence end to cut at.
		return null
	}

	head = head.trim()
	const rest = [carry.trim(), afterParagraph.trim()].filter(Boolean).join('\n\n')
	if (!head || !rest) return null
	return { head, rest }
}
