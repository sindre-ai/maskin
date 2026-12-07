import { describe, expect, it } from 'vitest'
import { buildReadmeMarkdown, readmeToolKind } from '../lib/integrations/readme'

describe('buildReadmeMarkdown', () => {
	it('lists owner, access and tools split into read and write', () => {
		const md = buildReadmeMarkdown({
			name: 'Linear',
			owner: 'Ada',
			defaultAgentAccess: 'read',
			tools: [
				{ name: 'create_issue', kind: 'write', description: 'Create an issue.\nMore text' },
				{ name: 'list_issues', kind: 'read', description: null },
			],
			note: null,
		})
		expect(md).toContain('# Linear')
		expect(md).toContain('Owner: Ada')
		expect(md).toContain('2 tools, 1 read and 1 write')
		expect(md).toContain('- create_issue: Create an issue.')
		expect(md).not.toContain('More text')
		expect(md).toContain('- list_issues')
	})

	it('says so when there is no owner and no tool list', () => {
		const md = buildReadmeMarkdown({
			name: 'Gmail',
			owner: null,
			defaultAgentAccess: 'none',
			tools: null,
			note: 'This tool has no tool list Maskin can read.',
		})
		expect(md).toContain('Owner: not set')
		expect(md).toContain('None: agents have no access')
		expect(md).toContain('no tool list Maskin can read')
	})
})

describe('readmeToolKind', () => {
	it("uses the tool's own read-only flag first", () => {
		expect(readmeToolKind({ name: 'send', annotations: { readOnlyHint: true } }, 'slack')).toBe(
			'read',
		)
		expect(
			readmeToolKind({ name: 'list_all', annotations: { readOnlyHint: false } }, 'slack'),
		).toBe('write')
	})

	it('takes the provider prefix off before the name check', () => {
		expect(readmeToolKind({ name: 'slack_list_users' }, 'slack')).toBe('read')
		expect(readmeToolKind({ name: 'slack_send_message' }, 'slack')).toBe('write')
		expect(readmeToolKind({ name: 'google_calendar_list_events' }, 'google-calendar')).toBe('read')
		expect(readmeToolKind({ name: 'list_issues' }, 'linear')).toBe('read')
	})
})
