import { type ToolAnnotationsLike, classifyTool, verbOf } from './tool-kinds'

/**
 * The tag of a tool found on a connected server, and the rung it starts at. Read from the tool's
 * name, its server hints and the first word of its description only, never from a message or any
 * customer data. A fixed rule list is enough: the tag is a verb, and a verb is in the name or in
 * the first word of the description, so no model call is needed.
 *
 * The old sorter (classifyTool in tool-kinds.ts) is the ceiling. The tagger may match it or be
 * stricter, never looser:
 *   - a tool the sorter calls a write is never tagged read and never starts at Read;
 *   - a tool the tagger cannot place starts at Off;
 *   - a write tag starts at Ask, a read tag at Read.
 * Where the name says read and the sorter says write (get_post), the two cannot be reconciled
 * without opening something, so the tool starts at Off and a person places it.
 */
export type ToolTag = 'read' | 'change' | 'send' | 'spend' | 'delete'

/** The rungs a found tool may start at. The ladder has more rungs, a new tool never starts there. */
export type StartRung = 'off' | 'read' | 'ask'

export interface ToolTagResult {
	/** null when the tagger cannot place the tool. */
	tag: ToolTag | null
	rung: StartRung
	/** One plain line for the page: what the tag was read from. */
	reason: string
}

export interface ToolToTag {
	provider: string
	name: string
	description?: string | null
	annotations?: ToolAnnotationsLike | null
}

/** Strictest last. When a tool carries words of several tags the strictest wins. */
const STRICTNESS: readonly ToolTag[] = ['read', 'change', 'send', 'spend', 'delete']

const words = (list: string): ReadonlySet<string> => new Set(list.split(/\s+/).filter(Boolean))

const DELETE_WORDS = words(
	'delete remove destroy drop purge erase revoke wipe truncate cancel terminate kill',
)
const SPEND_WORDS = words(
	'pay charge refund purchase buy order transfer payout withdraw deposit topup checkout subscribe',
)
const SEND_WORDS = words(
	'send post publish reply forward notify invite broadcast share comment dm tweet announce deliver',
)
const CHANGE_WORDS = words(
	`create update set add edit write upload move rename merge patch put insert upsert modify assign
	close open resolve reopen approve reject submit run execute trigger import save tag label star
	unstar follow unfollow join leave connect disconnect fork grant enable disable reset restart
	start stop pause resume archive restore sync schedule book apply clone copy duplicate generate
	build deploy push react mark toggle install`,
)
const READ_WORDS = words(
	'get list search read find fetch query describe show view count lookup retrieve download',
)

/**
 * Words that are a verb in one tool and a noun in another (get_post, list_order). After a read
 * word they do not count as a write word. The old sorter still counts them, so such a tool ends
 * at Off, which is the safe side.
 */
const NOUN_LIKE = words(
	'post comment share reply order charge transfer invite subscribe deposit tag label star book open close',
)

/** The words of a tool name: any fan-out prefix is stripped, then cut at _ - . and capitals. */
export function nameWords(toolName: string): string[] {
	return verbOf(toolName)
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.split(/[\s_\-.]+/)
		.map((w) => w.toLowerCase())
		.filter(Boolean)
}

function strictest(tags: readonly (ToolTag | null)[]): ToolTag | null {
	let best: ToolTag | null = null
	for (const tag of tags) {
		if (tag && (!best || STRICTNESS.indexOf(tag) > STRICTNESS.indexOf(best))) best = tag
	}
	return best
}

function writeTagOfWord(word: string): ToolTag | null {
	if (DELETE_WORDS.has(word)) return 'delete'
	if (SPEND_WORDS.has(word)) return 'spend'
	if (SEND_WORDS.has(word)) return 'send'
	if (CHANGE_WORDS.has(word)) return 'change'
	return null
}

/** Reads the name only. A write tag when any word is a write word, read when it starts with a read word. */
function tagFromName(toolName: string): ToolTag | null {
	const parts = nameWords(toolName)
	const first = parts[0] ?? ''
	const startsRead = READ_WORDS.has(first)
	const written = strictest(
		parts.map((w, i) => {
			if (startsRead && i > 0 && NOUN_LIKE.has(w)) return null
			return writeTagOfWord(w)
		}),
	)
	if (written) return written
	return startsRead ? 'read' : null
}

/**
 * The first word of a description, in its third-person form ("Sends a message", "Deletes the
 * file"). Only a write tag can come from it: a description can tighten a tool, it can never
 * call an unplaced tool a read.
 */
function tagFromDescription(description: string | null | undefined): ToolTag | null {
	const first = description
		?.trim()
		.match(/^[A-Za-z]+/)?.[0]
		?.toLowerCase()
	if (!first) return null
	const forms = [
		first,
		first.replace(/ies$/, 'y'),
		first.replace(/es$/, ''),
		first.replace(/s$/, ''),
	]
	return strictest(forms.map(writeTagOfWord))
}

const rungOf = (tag: ToolTag | null): StartRung =>
	tag === null ? 'off' : tag === 'read' ? 'read' : 'ask'

export function tagTool(tool: ToolToTag): ToolTagResult {
	const sorter = classifyTool(tool.provider, tool.name, tool.annotations)
	const fromName = tagFromName(tool.name)
	const fromDescription = tagFromDescription(tool.description)
	const destructive = tool.annotations?.destructiveHint === true ? 'delete' : null

	const writeTag = strictest([fromName === 'read' ? null : fromName, fromDescription, destructive])
	if (writeTag) {
		const source = destructive && writeTag === 'delete' ? 'the server marks it destructive' : null
		return {
			tag: writeTag,
			rung: 'ask',
			reason:
				source ?? (fromName === writeTag ? 'read from its name' : 'read from its description'),
		}
	}

	// No write word anywhere. A read is only a read when the old sorter agrees.
	if (sorter === 'read') {
		return {
			tag: 'read',
			rung: 'read',
			reason:
				fromName === 'read' ? 'read from its name' : 'the server or our list says it only reads',
		}
	}
	if (fromName === 'read') {
		return {
			tag: null,
			rung: 'off',
			reason: 'its name says read but our sorter treats it as a change, so a person places it',
		}
	}
	return { tag: null, rung: rungOf(null), reason: 'could not tell what it does from its name' }
}
