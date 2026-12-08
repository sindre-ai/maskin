import type { ActivityStep } from '@/components/agents/session-log-transcript'

const WORKING = 'Working'

/** Tools whose plain name can't be guessed from the verb in front of them. */
const TOOL_LABELS: Record<string, string> = {
	post_conversation_message: 'Writing a reply',
	get_comments: 'Reading comments',
	create_comment: 'Writing a comment',
	list_triggers: 'Checking triggers',
	get_trigger: 'Checking triggers',
	Read: 'Reading files',
	Glob: 'Looking through files',
	Grep: 'Looking through files',
	Edit: 'Editing files',
	Write: 'Editing files',
	WebSearch: 'Searching the web',
	WebFetch: 'Reading a web page',
	TodoWrite: 'Planning',
}

/** Verb prefixes that read the same whatever the tool is about. */
const VERB_LABELS: [prefix: string, label: string][] = [
	['get_', 'Looking things up'],
	['list_', 'Looking things up'],
	['search_', 'Looking things up'],
	['create_', 'Saving changes'],
	['update_', 'Saving changes'],
]

export function baseToolName(name: string): string {
	if (!name.startsWith('mcp__')) return name
	const rest = name.slice('mcp__'.length)
	const serverEnd = rest.indexOf('__')
	return serverEnd === -1 ? rest : rest.slice(serverEnd + 2)
}

/**
 * The tool's own name as the Steps list shows it, after the plain sentence: `list_objects`,
 * `Read`. A tool from another connected service shows the service first
 * (`github-sindre-ai search_code`); Maskin's own tools have no service prefix.
 */
export function toolDisplayName(name: string): string {
	if (!name.startsWith('mcp__')) return name
	const rest = name.slice('mcp__'.length)
	const serverEnd = rest.indexOf('__')
	if (serverEnd === -1) return rest
	const server = rest.slice(0, serverEnd)
	const tool = rest.slice(serverEnd + 2)
	return server === 'maskin' ? tool : `${server} ${tool}`
}

/**
 * A short plain line for what a step is doing, or null when the step should not
 * speak for the agent (its thinking, a shell command, a message from a person).
 * A tool with no friendly name reads "Working" rather than its raw name.
 */
export function plainStepLabel(step: ActivityStep): string | null {
	switch (step.kind) {
		case 'text':
			return 'Writing a reply'
		case 'error':
			return WORKING
		case 'thinking':
		case 'user':
			return null
		case 'tool_use': {
			const tool = baseToolName(step.tool ?? '')
			if (tool.toLowerCase() === 'bash') return null
			const exact = TOOL_LABELS[tool]
			if (exact) return exact
			return VERB_LABELS.find(([prefix]) => tool.startsWith(prefix))?.[1] ?? WORKING
		}
	}
}

/** What the agent is doing now: the latest step that has a plain line, else "Working". */
export function plainActivityLine(steps: ActivityStep[]): string {
	for (let i = steps.length - 1; i >= 0; i--) {
		const label = plainStepLabel(steps[i])
		if (label) return label
	}
	return WORKING
}

/**
 * The state line on the activity card: what the agent is doing now, from the latest step. Unlike
 * `plainActivityLine`, a thought is the latest step and says so instead of falling back to an
 * older step. Falls back to "Working" only when no step has a plain line.
 */
export function plainStateLine(steps: ActivityStep[]): string {
	for (let i = steps.length - 1; i >= 0; i--) {
		const step = steps[i]
		if (step.kind === 'thinking') return 'Thinking'
		const label = plainStepLabel(step)
		// A tool with no plain line says its own name instead of a bare "Working".
		if (label === WORKING && step.kind === 'tool_use' && step.tool) {
			return `Using ${toolDisplayName(step.tool)}`
		}
		if (label) return label
	}
	return WORKING
}

/** Row sentences for the card's Steps list, keyed by the tool they describe. */
const STEP_SENTENCES: Record<string, string> = {
	post_conversation_message: 'Wrote a reply',
	Read: 'Read a file',
	Glob: 'Looked through files',
	Grep: 'Looked through files',
	Edit: 'Edited a file',
	Write: 'Edited a file',
	WebSearch: 'Searched the web',
	WebFetch: 'Searched the web',
	TodoWrite: 'Made a plan',
	AskUserQuestion: 'Asked you a question',
	ask_user_question: 'Asked you a question',
	Bash: 'Ran a command',
}

export type StepIcon =
	| 'thought'
	| 'read'
	| 'edit'
	| 'lookup'
	| 'save'
	| 'web'
	| 'command'
	| 'ask'
	| 'reply'
	| 'plan'
	| 'tool'
	| 'error'

const SENTENCE_ICONS: Record<string, StepIcon> = {
	Thought: 'thought',
	'Read a file': 'read',
	'Looked through files': 'read',
	'Edited a file': 'edit',
	'Looked things up': 'lookup',
	'Saved changes': 'save',
	'Searched the web': 'web',
	'Ran a command': 'command',
	'Asked you a question': 'ask',
	'Wrote a reply': 'reply',
	'Made a plan': 'plan',
}

/**
 * One plain sentence, an icon and, for a tool call, the tool's own name for a step in the Steps
 * list ("Looked things up", `list_objects`). A tool with no friendly sentence reads "Used" and its
 * name; a failed step reads "Hit an error" and never shows the raw error text. `user` steps are
 * messages from a person, not agent work, so they have no row (null).
 */
export function plainStepRow(
	step: ActivityStep,
): { sentence: string; icon: StepIcon; tool?: string } | null {
	switch (step.kind) {
		case 'user':
			return null
		case 'thinking':
			return { sentence: 'Thought', icon: 'thought' }
		case 'text':
			return { sentence: 'Wrote a reply', icon: 'reply' }
		case 'error':
			return { sentence: 'Hit an error', icon: 'error' }
		case 'tool_use': {
			const tool = baseToolName(step.tool ?? '')
			const sentence =
				STEP_SENTENCES[tool] ??
				(tool.startsWith('get_') || tool.startsWith('list_') || tool.startsWith('search_')
					? 'Looked things up'
					: tool.startsWith('create_') || tool.startsWith('update_')
						? 'Saved changes'
						: 'Used')
			return {
				sentence,
				icon: SENTENCE_ICONS[sentence] ?? 'tool',
				tool: step.tool ? toolDisplayName(step.tool) : undefined,
			}
		}
	}
}

/**
 * One plain summary for a finished turn's line: what the agent did, counted by kind ("Looked up 2
 * things, read a file"). Three or more kinds read as one count ("Used 7 tools"), the same as on the
 * iPhone. Thoughts, replies and plans are not work worth naming, so a turn made only of those has
 * no summary (null) and the line says "Worked".
 */
export function plainTurnSummary(icons: StepIcon[]): string | null {
	const count = (icon: StepIcon) => icons.filter((i) => i === icon).length
	const lookup = count('lookup')
	const read = count('read')
	const edit = count('edit')
	const save = count('save')
	const web = count('web')
	const command = count('command')
	const ask = count('ask')
	const tool = count('tool')
	const parts: string[] = []
	if (lookup) parts.push(lookup === 1 ? 'looked something up' : `looked up ${lookup} things`)
	if (read) parts.push(read === 1 ? 'read a file' : `read ${read} files`)
	if (edit) parts.push(edit === 1 ? 'edited a file' : `edited ${edit} files`)
	if (save) parts.push(save === 1 ? 'saved a change' : `saved ${save} changes`)
	if (web) parts.push('searched the web')
	if (command) parts.push(command === 1 ? 'ran a command' : `ran ${command} commands`)
	if (ask) parts.push('asked you a question')
	if (tool) parts.push(tool === 1 ? 'used a tool' : `used ${tool} tools`)
	if (parts.length === 0) return null
	if (parts.length >= 3) {
		const total = lookup + read + edit + save + web + command + ask + tool
		return `Used ${total} tools`
	}
	const [first = '', ...rest] = parts
	return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(', ')
}
