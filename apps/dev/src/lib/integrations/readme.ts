import { classifyToolKind } from '@maskin/shared'

export interface ReadmeTool {
	name: string
	kind: 'read' | 'write'
	description: string | null
}

/**
 * Read or write for one listed tool. The tool's own read-only flag wins. Without one, the name
 * decides, after the provider prefix is taken off (slack_list_users is read, like list_users).
 */
export function readmeToolKind(
	tool: { name: string; annotations?: { readOnlyHint?: boolean } },
	provider: string,
): 'read' | 'write' {
	const hint = tool.annotations?.readOnlyHint
	if (typeof hint === 'boolean') return hint ? 'read' : 'write'
	const prefix = `${provider.replace(/-/g, '_')}_`
	return classifyToolKind(tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name)
}

const ACCESS_TEXT: Record<string, string> = {
	read: 'Read: agents may look things up, not change anything.',
	draft: 'Draft: agents may prepare changes, a person approves before anything goes out.',
	read_write: 'Full: agents may read and act.',
	none: 'None: agents have no access unless given it one by one.',
}

/**
 * The readme as plain markdown, so a person and an agent read the same text. Built only from
 * the card (owner, access) and the tool list the provider's server returned.
 */
export function buildReadmeMarkdown(input: {
	name: string
	owner: string | null
	defaultAgentAccess: string | null
	tools: ReadmeTool[] | null
	note: string | null
}): string {
	const lines = [`# ${input.name}`, '']
	lines.push(`Owner: ${input.owner ?? 'not set'}`)
	lines.push(
		`Agent access: ${ACCESS_TEXT[input.defaultAgentAccess ?? 'read'] ?? input.defaultAgentAccess}`,
		'',
	)
	if (!input.tools || input.tools.length === 0) {
		lines.push(input.note ?? 'No tools listed.')
		return lines.join('\n')
	}
	const reads = input.tools.filter((t) => t.kind === 'read')
	const writes = input.tools.filter((t) => t.kind === 'write')
	lines.push(
		`What it offers: ${input.tools.length} tools, ${reads.length} read and ${writes.length} write.`,
		'',
	)
	for (const [title, group] of [
		['Read tools', reads],
		['Write tools', writes],
	] as const) {
		if (group.length === 0) continue
		lines.push(`## ${title}`)
		for (const t of group) {
			const firstLine = t.description?.split('\n')[0]
			lines.push(firstLine ? `- ${t.name}: ${firstLine}` : `- ${t.name}`)
		}
		lines.push('')
	}
	return lines.join('\n').trimEnd()
}
