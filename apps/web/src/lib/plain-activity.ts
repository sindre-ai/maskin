import type { ActivityStep } from '@/components/agents/session-log-transcript'
import i18n from '@/lib/i18n'

// Every sentence here is looked up by its English text, so the English wording below stays the
// source and the key never drifts from it. The Danish is in locales/leftovers/sweep.da.json.
function plain(english: string, options?: Record<string, unknown>): string {
	return i18n.t(
		`leftovers:sweep.activity.${english.replace(/[^A-Za-z0-9]+/g, '_').toLowerCase()}`,
		{
			defaultValue: english,
			...options,
		},
	)
}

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
function englishStepLabel(step: ActivityStep): string | null {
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

export function plainStepLabel(step: ActivityStep): string | null {
	const label = englishStepLabel(step)
	return label === null ? null : plain(label)
}

/** What the agent is doing now: the latest step that has a plain line, else "Working". */
export function plainActivityLine(steps: ActivityStep[]): string {
	for (let i = steps.length - 1; i >= 0; i--) {
		const label = englishStepLabel(steps[i])
		if (label) return plain(label)
	}
	return plain(WORKING)
}

/**
 * The state line on the activity card: what the agent is doing now, from the latest step. Unlike
 * `plainActivityLine`, a thought is the latest step and says so instead of falling back to an
 * older step. Falls back to "Working" only when no step has a plain line.
 */
export function plainStateLine(steps: ActivityStep[]): string {
	for (let i = steps.length - 1; i >= 0; i--) {
		const step = steps[i]
		if (step.kind === 'thinking') return plain('Thinking')
		const label = englishStepLabel(step)
		// A tool with no plain line says its own name instead of a bare "Working".
		if (label === WORKING && step.kind === 'tool_use' && step.tool) {
			return plain('Using {{tool}}', { tool: toolDisplayName(step.tool) })
		}
		if (label) return plain(label)
	}
	return plain(WORKING)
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
			return { sentence: plain('Thought'), icon: 'thought' }
		case 'text':
			return { sentence: plain('Wrote a reply'), icon: 'reply' }
		case 'error':
			return { sentence: plain('Hit an error'), icon: 'error' }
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
				sentence: plain(sentence),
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
	const part = (key: string, n: number) => i18n.t(`leftovers:sweep.turn.${key}`, { count: n })
	const parts: string[] = []
	if (lookup) parts.push(part('lookup', lookup))
	if (read) parts.push(part('read', read))
	if (edit) parts.push(part('edit', edit))
	if (save) parts.push(part('save', save))
	if (web) parts.push(part('web', 1))
	if (command) parts.push(part('command', command))
	if (ask) parts.push(part('ask', 1))
	if (tool) parts.push(part('tool', tool))
	if (parts.length === 0) return null
	if (parts.length >= 3) {
		const total = lookup + read + edit + save + web + command + ask + tool
		return i18n.t('leftovers:sweep.turn.total', { count: total })
	}
	const [first = '', ...rest] = parts
	return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(', ')
}
