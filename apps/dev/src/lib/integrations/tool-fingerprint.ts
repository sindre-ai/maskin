import { createHash } from 'node:crypto'
import { type StartRung, type ToolTag, type ToolToTag, tagTool } from './tool-tags'

/**
 * A fingerprint of what a tool's definition says: its name, its full description and the shape of
 * its input. It is what a person looked at when the tool was connected, so a later change to any
 * of the three is something to notice. Hashed only, the text itself is not kept.
 */
export interface ToolDefinition {
	name: string
	description?: string | null
	inputSchema?: unknown
}

/** Stable JSON: object keys sorted, so the same shape always hashes the same. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
	if (value && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
	}
	return JSON.stringify(value ?? null)
}

export function fingerprintTool(tool: ToolDefinition): string {
	const body = canonical({
		name: tool.name,
		description: tool.description ?? '',
		input: tool.inputSchema ?? null,
	})
	return createHash('sha256').update(body).digest('hex')
}

export interface ReconciledTool {
	name: string
	tag: ToolTag | null
	/** The safe starting rung. A changed tool is always sent back to it, never anywhere higher. */
	rung: StartRung
	/** True when a stored fingerprint exists and the definition no longer matches it. */
	changed: boolean
	fingerprint: string
}

/**
 * Compares the tools a server lists now with the fingerprints stored when it was connected.
 * A tool whose fingerprint differs goes back to its safe starting rung with changed set; a tool
 * with no stored fingerprint is new, not changed. The rung returned is always the tagger's start
 * rung (Off, Read or Ask), so this can only tighten what a person set, never raise it.
 * Pure: it stores nothing. The caller keeps the returned fingerprints.
 */
export function reconcileToolFingerprints(
	provider: string,
	stored: Readonly<Record<string, string>> | null | undefined,
	listed: readonly (ToolDefinition & Pick<ToolToTag, 'annotations'>)[],
): { tools: ReconciledTool[]; fingerprints: Record<string, string> } {
	const fingerprints: Record<string, string> = {}
	const tools = listed.map((t) => {
		const fingerprint = fingerprintTool(t)
		const { tag, rung } = tagTool({
			provider,
			name: t.name,
			description: t.description,
			annotations: t.annotations,
		})
		const before = stored?.[t.name]
		fingerprints[t.name] = fingerprint
		return {
			name: t.name,
			tag,
			rung,
			changed: before !== undefined && before !== fingerprint,
			fingerprint,
		}
	})
	return { tools, fingerprints }
}
