import { NO_GROUP_TOOLS, groupsOf } from '../integrations/tool-groups'
import { readToolNamesOf, verbOf } from '../integrations/tool-kinds'
import { FINANCE_PROVIDERS } from './finance-tools'

/**
 * What a tool does, in one word, as the Tools tab and the tool page show it. Every tag is read from
 * code that already decides how the tool is treated; none is guessed from a description.
 *
 *   read    the tool only looks (the provider's read list)
 *   send    the tool sends or publishes: it sits in an action group that has a draft path
 *   spend   a write on a finance provider, which asks a person whatever the rung
 *   delete  a write whose name says delete, remove, withdraw or trash
 *   change  any other write
 */
export type ToolTag = 'read' | 'change' | 'send' | 'spend' | 'delete'

export interface PageTool {
	/** The tool's own name, with a per-identity prefix stripped. */
	name: string
	tag: ToolTag
	/** The action group the tool is in, or null when it follows the integration level. */
	group: string | null
}

const DELETE_WORDS: ReadonlySet<string> = new Set(['delete', 'remove', 'withdraw', 'trash'])

function tagOfWrite(provider: string, toolName: string, groupSends: boolean): ToolTag {
	if (FINANCE_PROVIDERS.has(provider)) return 'spend'
	if (groupSends) return 'send'
	const words = verbOf(toolName)
		.toLowerCase()
		.split(/[_\-.]/)
	return words.some((w) => DELETE_WORDS.has(w)) ? 'delete' : 'change'
}

/**
 * The tools this code names for one provider: its read tools, the writes in each action group and
 * the writes left in no group on purpose. A provider whose tools the code does not list (an added
 * server, a provider with no curated list) returns none: nothing is invented.
 */
export function toolsOfProvider(provider: string): PageTool[] {
	const tools = new Map<string, PageTool>()
	for (const name of readToolNamesOf(provider)) tools.set(name, { name, tag: 'read', group: null })
	for (const group of groupsOf(provider)) {
		for (const name of group.tools) {
			tools.set(name, { name, tag: tagOfWrite(provider, name, group.draft), group: group.key })
		}
	}
	for (const name of NO_GROUP_TOOLS[provider] ?? []) {
		if (!tools.has(name))
			tools.set(name, { name, tag: tagOfWrite(provider, name, false), group: null })
	}
	return [...tools.values()].sort((a, b) => a.name.localeCompare(b.name))
}
