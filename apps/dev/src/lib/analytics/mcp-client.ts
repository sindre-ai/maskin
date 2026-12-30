// Which MCP client family a request came from, for the `client` property on
// `mcp_tool_call`. Derived from the User-Agent header and nothing else.
//
// Privacy contract: the raw User-Agent is NEVER returned or stored. It carries
// OS and build versions, and it is self-reported, so the answer is a hint, not
// an identity. The output is one of a fixed set of labels, so no header value
// can reach analytics through this function.

export const MCP_CLIENTS = [
	'maskin_probe',
	'claude_code',
	'cursor',
	'vscode',
	'claude_desktop',
	'claude_ai',
	'chatgpt',
	'other',
] as const

export type McpClient = (typeof MCP_CLIENTS)[number]

// Order matters: Cursor and VS Code both ship on Electron, so the specific
// names are tested before anything generic. `claude_desktop` is deliberately
// narrow: a bare /claude/ would also swallow Claude.ai's connector traffic,
// which has to stay `other` until its User-Agent has been observed in real
// data (see the tech spec's win-biasing risk).
//
// `maskin_probe` is our own production canary (User-Agent `maskin-probe/1`). It
// is FIRST so no other pattern can claim it, even a User-Agent that also names
// claude-cli: probe traffic must never read as a real client.
const CLIENT_FAMILIES: ReadonlyArray<readonly [McpClient, RegExp]> = [
	['maskin_probe', /maskin-probe/i],
	['claude_code', /claude-cli|claude[ _-]code/i],
	['cursor', /cursor/i],
	['vscode', /vscode|visual studio code/i],
	['claude_desktop', /claude[ _-]?desktop|^claude\/[\d.]+.*electron/i],
]

export function classifyMcpClient(userAgent: string | null | undefined): McpClient {
	if (!userAgent) return 'other'
	for (const [client, pattern] of CLIENT_FAMILIES) {
		if (pattern.test(userAgent)) return client
	}
	return 'other'
}

// A Claude connector token names its client by the host of the client_id URL on its grant.
// Only allowlisted clients get a label of their own, so the grant can never inject free text.
const OAUTH_CLIENT_HOSTS: Readonly<Record<string, McpClient>> = {
	'claude.ai': 'claude_ai',
	'chatgpt.com': 'chatgpt',
}

export function oauthClientLabel(clientId: string): McpClient {
	try {
		return OAUTH_CLIENT_HOSTS[new URL(clientId).hostname.toLowerCase()] ?? 'other'
	} catch {
		return 'other'
	}
}

/**
 * Which outside tool to show as "via ..." on what this request writes, or null for no mark.
 * A call made with an agent actor's own key is Maskin's own agent, and our own probe is not a
 * person's tool, so neither is marked. The agent check must come from the actor the server
 * resolved from the key, never from a header the caller sets. A connector token names its client
 * through its grant; every other caller is read from the User-Agent, with `other` as the fallback.
 */
export function resolveViaClient(args: {
	userAgent: string | null | undefined
	oauthClient: McpClient | null | undefined
	actorIsAgent: boolean
}): Exclude<McpClient, 'maskin_probe'> | null {
	if (args.actorIsAgent) return null
	const client =
		args.oauthClient && args.oauthClient !== 'other'
			? args.oauthClient
			: classifyMcpClient(args.userAgent)
	return client === 'maskin_probe' ? null : client
}
