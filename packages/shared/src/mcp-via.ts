// The outside tool that wrote something through MCP on a person's behalf, shown in the app as
// "via Claude" next to the person's name. A fixed list: the key is what gets stored with the write,
// so no caller text (a user-agent, a client name) can ever reach a screen through it.

/** Header the MCP server adds to its calls back to the API. Only these keys are accepted. */
export const MCP_VIA_HEADER = 'x-maskin-via'

export const MCP_VIA_CLIENTS = [
	'claude_code',
	'cursor',
	'vscode',
	'claude_desktop',
	'claude_ai',
	'chatgpt',
	'other',
] as const

export type McpViaClient = (typeof MCP_VIA_CLIENTS)[number]

const MCP_VIA_LABELS: Record<McpViaClient, string> = {
	claude_code: 'Claude Code',
	claude_desktop: 'Claude',
	claude_ai: 'Claude',
	cursor: 'Cursor',
	vscode: 'VS Code',
	chatgpt: 'ChatGPT',
	// A tool we cannot name still did not come from the person typing.
	other: 'MCP',
}

/** The stored key if it is on the list, else null. Anything else is dropped, never shown. */
export function parseMcpVia(value: unknown): McpViaClient | null {
	return typeof value === 'string' && (MCP_VIA_CLIENTS as readonly string[]).includes(value)
		? (value as McpViaClient)
		: null
}

/** The words next to the name, for example "via Claude". Null when nothing valid is stored. */
export function mcpViaLabel(value: unknown): string | null {
	const key = parseMcpVia(value)
	return key ? `via ${MCP_VIA_LABELS[key]}` : null
}
