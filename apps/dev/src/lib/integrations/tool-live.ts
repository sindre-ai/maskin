import { probeMcpToolsWithHeaders } from './mcp-probe'
import type { ToolDefinition } from './tool-fingerprint'

/**
 * A fresh listing of a custom server's tools, so a call can be judged on the text the server has
 * now even when the agent never listed tools first. The gateway holds no listing of its own, so
 * this asks the server, with the server's own saved headers, and keeps the answer for a short
 * while so a burst of calls asks once. A failed read is never kept: the next call asks again.
 */
const LIVE_TTL_MS = 60_000
const LIVE_TIMEOUT_MS = 5_000
const LIVE_CACHE_MAX = 200

const kept = new Map<string, { at: number; tools: ToolDefinition[] }>()
const inflight = new Map<string, Promise<ToolDefinition[] | null>>()

/** Test seam. */
export function clearLiveToolCache(): void {
	kept.clear()
	inflight.clear()
}

export async function liveToolDefinitions(
	key: string,
	target: () => Promise<{ url: string; headers: Record<string, string> }>,
	now: () => number = Date.now,
): Promise<ToolDefinition[] | null> {
	const hit = kept.get(key)
	if (hit && now() - hit.at < LIVE_TTL_MS) return hit.tools
	const running = inflight.get(key)
	if (running) return running
	const run = (async () => {
		try {
			const { url, headers } = await target()
			const probe = await probeMcpToolsWithHeaders(url, headers, LIVE_TIMEOUT_MS)
			if (!probe.ok) return null
			const tools = probe.tools.map((t) => t.definition)
			if (kept.size >= LIVE_CACHE_MAX && !kept.has(key)) {
				const oldest = kept.keys().next().value
				if (oldest !== undefined) kept.delete(oldest)
			}
			kept.set(key, { at: now(), tools })
			return tools
		} catch {
			return null
		} finally {
			inflight.delete(key)
		}
	})()
	inflight.set(key, run)
	return run
}
