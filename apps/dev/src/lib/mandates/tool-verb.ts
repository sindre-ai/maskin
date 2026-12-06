/**
 * The action kind of a tool that sits in no group, read from the first word of its name (the first
 * step of the rule that a tool is read or write by the server's hints, then by its name, else
 * write). It changes only how an unplaced tool is read, never a tool already in a group.
 *
 *   get, list, search, read            reads
 *   create, update, send, post         writes
 *   delete, remove                     writes that are not reversible
 *   anything else                      a write, and the name is published as not recognised
 *
 * A destructive hint from the server marks the action not reversible, so it is never a Do and tell
 * candidate. A read-only hint makes a tool a read only when the server says so and the name does
 * not say otherwise (a missing hint never makes a read).
 */
export interface ToolHints {
	readOnlyHint?: boolean
	destructiveHint?: boolean
}

export interface UnplacedToolKind {
	write: boolean
	reversible: boolean
	/** false when the first word is not one of the eight known verbs. */
	recognised: boolean
	firstWord: string
}

const READ_VERBS: ReadonlySet<string> = new Set(['get', 'list', 'search', 'read'])
const WRITE_VERBS: ReadonlySet<string> = new Set(['create', 'update', 'send', 'post'])
const IRREVERSIBLE_VERBS: ReadonlySet<string> = new Set(['delete', 'remove'])

/**
 * The first word of a tool name: a fan-out prefix is stripped (`acc__publish_post`), then the name
 * is cut at the first underscore, hyphen, dot or capital letter (`CreateFinanceVoucher`).
 */
export function firstWordOf(toolName: string): string {
	const i = toolName.lastIndexOf('__')
	const bare = i === -1 ? toolName : toolName.slice(i + 2)
	const match = /^[a-z]+|^[A-Z][a-z]*/.exec(bare)
	return (match?.[0] ?? '').toLowerCase()
}

export function classifyUnplacedTool(toolName: string, hints?: ToolHints | null): UnplacedToolKind {
	const firstWord = firstWordOf(toolName)
	const destructive = hints?.destructiveHint === true
	if (READ_VERBS.has(firstWord)) {
		return { write: false, reversible: true, recognised: true, firstWord }
	}
	if (WRITE_VERBS.has(firstWord)) {
		return { write: true, reversible: !destructive, recognised: true, firstWord }
	}
	if (IRREVERSIBLE_VERBS.has(firstWord)) {
		return { write: true, reversible: false, recognised: true, firstWord }
	}
	// Not recognised: a write, as the fail-closed default. A server that says read-only is believed
	// only when it does not also say destructive.
	if (hints?.readOnlyHint === true && !destructive) {
		return { write: false, reversible: true, recognised: false, firstWord }
	}
	return { write: true, reversible: !destructive, recognised: false, firstWord }
}

/**
 * The tool names whose first word is not recognised, sorted and without duplicates. Published so
 * an owner can place them in a group. They count as writes and ask meanwhile.
 */
export function unrecognisedToolNames(toolNames: readonly string[]): string[] {
	const names = new Set<string>()
	for (const name of toolNames) {
		if (!classifyUnplacedTool(name).recognised) names.add(name)
	}
	return [...names].sort()
}
