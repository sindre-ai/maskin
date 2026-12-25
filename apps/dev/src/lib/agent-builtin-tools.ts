/**
 * Per-agent switches for the built-in tools that can reach outside the workspace: web fetch, web
 * search and the agent's computer. All three are on for every agent. An agent's metadata keeps only
 * the ones switched OFF, so an agent with no entry (every agent today) is unchanged.
 *
 * Why they exist: they count as ways to send in the iCloud Read rule (see providers/icloud/send-rule.ts).
 * A mail with hidden instructions could push private mail out through any of them.
 *
 * What they do not cover: the switch turns off the CLI's own tools and the computer routes. A session
 * still has a shell, and a shell can reach the web (curl, for one). The send rule therefore counts a
 * protection that is narrower than "no way out": it is one layer, not a sandbox.
 */

export const BUILTIN_TOOLS = ['web_fetch', 'web_search', 'computer'] as const
export type BuiltinTool = (typeof BUILTIN_TOOLS)[number]

/** The metadata key that holds the list of tools switched off. */
export const BUILTIN_OFF_KEY = 'builtin_tools_off'

/** The plain name of each switch, used in refusal sentences. */
export const BUILTIN_TOOL_LABEL: Record<BuiltinTool, string> = {
	web_fetch: 'web fetch',
	web_search: 'web search',
	computer: 'its computer',
}

/** The CLI tool name each web switch turns off. The computer is gated in the desktop routes instead. */
export const BUILTIN_DISALLOWED_CLI_TOOL: Partial<Record<BuiltinTool, string>> = {
	web_fetch: 'WebFetch',
	web_search: 'WebSearch',
}

const isBuiltinTool = (value: unknown): value is BuiltinTool =>
	typeof value === 'string' && (BUILTIN_TOOLS as readonly string[]).includes(value)

/** Clean list for a write: known names only, no duplicates, in the fixed order. */
export function normalizeBuiltinOff(input: unknown): BuiltinTool[] {
	if (!Array.isArray(input)) return []
	const wanted = new Set(input.filter(isBuiltinTool))
	return BUILTIN_TOOLS.filter((tool) => wanted.has(tool))
}

/** The tools switched off on an agent, read off its metadata. Anything unreadable reads as none off. */
export function builtinOffFromMetadata(metadata: unknown): BuiltinTool[] {
	return normalizeBuiltinOff((metadata as Record<string, unknown> | null)?.[BUILTIN_OFF_KEY])
}

/** The tools still on, given the ones off. */
export const builtinOn = (off: readonly BuiltinTool[]): BuiltinTool[] =>
	BUILTIN_TOOLS.filter((tool) => !off.includes(tool))

/**
 * The launch env a session gets from the agent's switches. Only ever sets a variable to '1': a route
 * that already switches web search off for everyone is not undone by an agent that left it on.
 * agent-run.sh turns these into --disallowedTools. The computer is not here: it is gated in the
 * desktop routes, where the call arrives.
 */
export function builtinLaunchEnv(metadata: unknown): Record<string, string> {
	const off = builtinOffFromMetadata(metadata)
	return {
		...(off.includes('web_fetch') ? { MASKIN_DISABLE_WEB_FETCH: '1' } : {}),
		...(off.includes('web_search') ? { MASKIN_DISABLE_WEB_SEARCH: '1' } : {}),
	}
}
