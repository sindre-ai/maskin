import { type AgentAccess, isKeychainMode } from './agent-access'
import { CUSTOM_MCP_PROVIDER } from './custom-mcp'
import { providerHasDraft } from './tool-kinds'

/**
 * Whether this access level makes no sense for the integration. A saved key or login is on or
 * off (read_write or no row). A custom tool server has the full levels only when Maskin can
 * sit in front of it (an HTTP server at a public address, see isGatewayable); otherwise, like
 * a stdio server that runs inside the container, it is on (read_write) or off (none). Draft is
 * only for a provider with at least one draft tool: elsewhere it would be Read under another name.
 */
export function levelNotAllowed(
	target: { provider: string; providerMode: string; gated: boolean; drafts?: boolean },
	access: string,
): 'keychain_access' | 'custom_access' | 'draft_unavailable' | null {
	if (isKeychainMode(target.providerMode as never)) {
		return access !== 'read_write' && access !== 'none' ? 'keychain_access' : null
	}
	if (target.provider === CUSTOM_MCP_PROVIDER && !target.gated && access === 'read') {
		return 'custom_access'
	}
	if (access === 'draft' && !providerHasDraft(target.provider, target.drafts)) {
		return 'draft_unavailable'
	}
	return null
}

const RANK: Record<AgentAccess, number> = { none: 0, read: 1, draft: 2, read_write: 3 }

/** Whether `have` already covers `want`: read & write covers draft and read, draft covers read. */
export function accessCovers(have: AgentAccess, want: AgentAccess): boolean {
	return RANK[have] >= RANK[want]
}

/** Apple builds, which report themselves in X-Client-Source. */
const APPLE_SOURCES = new Set(['ios', 'macos', 'watchos', 'tvos'])

/**
 * An Apple build from before Draft reads an unknown level as "No access", which would show a Draft
 * agent as locked out and let a person undo it by accident. The builds that know Draft say so with
 * X-Client-Levels: draft, so any other Apple caller is shown Draft as Read: what it can still do
 * with the integration is look, and no saved level changes. The web, MCP and every other caller
 * see the stored value.
 */
export function levelForClient<T extends string>(
	level: T,
	headers: { source?: string | null; levels?: string | null },
): T | 'read' {
	if (level !== 'draft') return level
	const source = headers.source?.trim().toLowerCase()
	if (!source || !APPLE_SOURCES.has(source)) return level
	return headers.levels
		?.toLowerCase()
		.split(',')
		.map((s) => s.trim())
		.includes('draft')
		? level
		: 'read'
}
