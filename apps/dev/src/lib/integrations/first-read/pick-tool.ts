import { classifyTool } from '../tool-kinds'

export interface ListedTool {
	name: string
	inputSchema?: { required?: string[] } | null
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null
}

/** Tools that read who is signed in or what the server is, not the customer's data. */
const NOT_DATA =
	/(whoami|^me$|_me$|current_user|profile|account|auth|ping|health|version|docs?$|documentation|feedback)/i

/** A list or search comes first: it is the read that says whether there is data. */
const LIST_LIKE = /^(list|search|find|query|get_all|recent|latest)[_-]|[_-](list|search)$/i

/**
 * The tool to call for a first read: a read by the provider's own classification (curated list,
 * the server's readOnlyHint, or the name rules), needing no arguments at all. Null when the server
 * has none, which is the "needs something we cannot pick" case (a board id, a folder).
 */
export function pickReadTool(provider: string, tools: ListedTool[]): ListedTool | null {
	const candidates = tools.filter((tool) => {
		if ((tool.inputSchema?.required?.length ?? 0) > 0) return false
		if (tool.annotations?.destructiveHint) return false
		return classifyTool(provider, tool.name, tool.annotations) === 'read'
	})
	const data = candidates.filter((tool) => !NOT_DATA.test(tool.name))
	return data.find((tool) => LIST_LIKE.test(tool.name)) ?? data[0] ?? null
}
