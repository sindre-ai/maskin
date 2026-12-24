import type { Database } from '@maskin/db'
import { type CustomMcpServer, isGatewayable } from './custom-mcp'
import { fillKeychainReferences } from './custom-mcp-keychain'
import { probeMcpToolsWithHeaders } from './mcp-probe'

/**
 * The approved baseline for a custom server: a hash of each tool's definition as the server lists
 * it now. The save route calls this itself and stores the result, so the hashes never come from the
 * browser. The server is probed with its own saved headers, not with anything the caller sent.
 *
 * Returns undefined when it cannot be taken (a server the gateway cannot reach, a header that
 * cannot be filled, an unreachable or silent server). Saving still works then, with no baseline,
 * and nothing is flagged later.
 */
export async function captureToolBaseline(
	db: Database,
	input: {
		workspaceId: string
		callerId: string
		label: string
		server: CustomMcpServer
		/** Cap on the whole probe. A save passes 5000 so a slow server never holds it up. */
		timeoutMs?: number
	},
): Promise<Record<string, string> | undefined> {
	const { server } = input
	if (!isGatewayable(server) || !server.url) return undefined
	try {
		const filled = await fillKeychainReferences(
			db,
			{
				workspaceId: input.workspaceId,
				actorId: input.callerId,
				serverLabel: input.label,
				outboundTarget: new URL(server.url).hostname,
			},
			server.headers ?? {},
		)
		// A header still holding a placeholder only the agent's container could fill is dropped,
		// as the gateway does.
		const headers = Object.fromEntries(
			Object.entries(filled).filter(([, v]) => !/\$\{[^}]*\}/.test(v)),
		)
		const probe = await probeMcpToolsWithHeaders(server.url, headers, input.timeoutMs)
		if (!probe.ok) return undefined
		const baseline = Object.fromEntries(probe.tools.map((t) => [t.name, t.fingerprint]))
		return Object.keys(baseline).length > 0 ? baseline : undefined
	} catch {
		return undefined
	}
}
