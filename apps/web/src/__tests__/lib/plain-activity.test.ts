import type { ActivityStep } from '@/components/agents/session-log-transcript'
import {
	plainActivityLine,
	plainStateLine,
	plainStepLabel,
	plainStepRow,
	plainTurnSummary,
	toolDisplayName,
} from '@/lib/plain-activity'
import { describe, expect, it } from 'vitest'

const tool = (name: string): ActivityStep => ({
	id: name,
	kind: 'tool_use',
	text: name,
	tool: name,
})

describe('plainStepLabel', () => {
	it('maps known tools to short plain verbs, ignoring the mcp server prefix', () => {
		expect(plainStepLabel(tool('mcp__maskin__get_comments'))).toBe('Reading comments')
		expect(plainStepLabel(tool('mcp__maskin__list_triggers'))).toBe('Checking triggers')
		expect(plainStepLabel(tool('mcp__maskin__post_conversation_message'))).toBe('Writing a reply')
		expect(plainStepLabel(tool('Read'))).toBe('Reading files')
	})

	it('falls back to the verb at the front of the tool name', () => {
		expect(plainStepLabel(tool('mcp__maskin__list_objects'))).toBe('Looking things up')
		expect(plainStepLabel(tool('mcp__maskin__update_objects'))).toBe('Saving changes')
	})

	it('reads "Working" for a tool with no friendly name', () => {
		expect(plainStepLabel(tool('mcp__maskin__desktop_run'))).toBe('Working')
		expect(plainStepLabel({ id: 'x', kind: 'tool_use', text: 'Old step' })).toBe('Working')
	})

	it('has no line for Bash, thoughts or user messages', () => {
		expect(plainStepLabel(tool('Bash'))).toBeNull()
		expect(plainStepLabel({ id: 't', kind: 'thinking', text: 'Thinking…' })).toBeNull()
		expect(plainStepLabel({ id: 'u', kind: 'user', text: 'hi' })).toBeNull()
	})
})

describe('plainActivityLine', () => {
	it('uses the latest step that has a plain line', () => {
		expect(
			plainActivityLine([
				tool('mcp__maskin__get_comments'),
				tool('Bash'),
				{ id: 't', kind: 'thinking', text: 'Thinking…' },
			]),
		).toBe('Reading comments')
	})

	it('reads "Working" when no step has a plain line', () => {
		expect(plainActivityLine([tool('Bash')])).toBe('Working')
		expect(plainActivityLine([])).toBe('Working')
	})
})

describe('plainStateLine', () => {
	it('says Thinking when the latest step is a thought, not an older tool', () => {
		expect(plainStateLine([tool('Read'), { id: 't', kind: 'thinking', text: 'Thinking…' }])).toBe(
			'Thinking',
		)
	})

	it('says Planning for the plan tool and falls back to Working', () => {
		expect(plainStateLine([tool('TodoWrite')])).toBe('Planning')
		expect(plainStateLine([])).toBe('Working')
	})

	it('says Using and the tool name when the tool has no plain line', () => {
		expect(plainStateLine([tool('mcp__maskin__desktop_run')])).toBe('Using desktop_run')
		expect(plainStateLine([tool('mcp__slack__slack_get_permalink')])).toBe(
			'Using slack slack_get_permalink',
		)
	})
})

describe('toolDisplayName', () => {
	it('drops the server for Maskin tools and puts another service first', () => {
		expect(toolDisplayName('mcp__maskin__list_objects')).toBe('list_objects')
		expect(toolDisplayName('mcp__github-sindre-ai__search_code')).toBe(
			'github-sindre-ai search_code',
		)
		expect(toolDisplayName('Read')).toBe('Read')
	})
})

describe('plainStepRow', () => {
	it('gives the plain sentence and then the tool name', () => {
		expect(plainStepRow(tool('mcp__maskin__get_objects'))).toMatchObject({
			sentence: 'Looked things up',
			tool: 'get_objects',
		})
		expect(plainStepRow(tool('Bash'))).toMatchObject({ sentence: 'Ran a command', tool: 'Bash' })
		expect(plainStepRow(tool('AskUserQuestion'))?.sentence).toBe('Asked you a question')
		expect(plainStepRow(tool('mcp__github-sindre-ai__search_code'))?.tool).toBe(
			'github-sindre-ai search_code',
		)
	})

	it('reads Used for a tool with no plain sentence', () => {
		expect(plainStepRow(tool('SomeUnknownTool'))).toMatchObject({
			sentence: 'Used',
			tool: 'SomeUnknownTool',
		})
	})

	it('says Hit an error for a failed step, never the raw error text', () => {
		expect(plainStepRow({ id: 'e', kind: 'error', text: 'ECONNRESET at 10.0.0.1' })).toEqual({
			sentence: 'Hit an error',
			icon: 'error',
		})
	})

	it("gives a thought one line with no text behind it, and skips a person's message", () => {
		expect(plainStepRow({ id: 't', kind: 'thinking', text: 'secret reasoning' })?.sentence).toBe(
			'Thought',
		)
		expect(plainStepRow({ id: 'u', kind: 'user', text: 'hi' })).toBeNull()
	})
})

describe('plainTurnSummary', () => {
	it('counts the work by kind, lookups first, and names at most two kinds', () => {
		expect(plainTurnSummary(['lookup', 'lookup', 'thought'])).toBe('Looked up 2 things')
		expect(plainTurnSummary(['read', 'lookup'])).toBe('Looked something up, read a file')
		expect(plainTurnSummary(['read', 'read', 'edit'])).toBe('Read 2 files, edited a file')
		expect(plainTurnSummary(['tool', 'tool', 'tool'])).toBe('Used 3 tools')
	})

	it('reads as one count when the work spans three or more kinds', () => {
		expect(plainTurnSummary(['read', 'read', 'edit', 'command'])).toBe('Used 4 tools')
		expect(plainTurnSummary(['lookup', 'lookup', 'lookup', 'read', 'web', 'thought'])).toBe(
			'Used 5 tools',
		)
	})

	it('has no summary when the steps are only thoughts, replies or plans', () => {
		expect(plainTurnSummary(['thought', 'reply', 'plan'])).toBeNull()
		expect(plainTurnSummary([])).toBeNull()
	})
})
