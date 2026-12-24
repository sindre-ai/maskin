import { describe, expect, it } from 'vitest'
import { pickReadTool } from '../../../../lib/integrations/first-read/pick-tool'

const noArgs = { type: 'object' }

describe('pickReadTool', () => {
	it('takes a list read that needs no arguments', () => {
		const tool = pickReadTool('linear', [
			{ name: 'create_issue', inputSchema: noArgs },
			{ name: 'list_issues', inputSchema: { required: ['team'] } },
			{ name: 'list_teams', inputSchema: noArgs },
		])
		expect(tool?.name).toBe('list_teams')
	})

	it("uses the server's own read-only hint, and skips tools that say they destroy", () => {
		const tool = pickReadTool('someone', [
			{
				name: 'board_overview',
				inputSchema: noArgs,
				annotations: { readOnlyHint: true, destructiveHint: true },
			},
			{ name: 'board_overview2', inputSchema: noArgs, annotations: { readOnlyHint: true } },
		])
		expect(tool?.name).toBe('board_overview2')
	})

	it('skips tools that only say who is signed in', () => {
		expect(
			pickReadTool('linear', [
				{ name: 'get_profile', inputSchema: noArgs },
				{ name: 'list_projects', inputSchema: noArgs },
			])?.name,
		).toBe('list_projects')
		expect(pickReadTool('linear', [{ name: 'get_profile', inputSchema: noArgs }])).toBeNull()
	})

	it('returns null when every read needs an argument, such as a board id', () => {
		expect(
			pickReadTool('miro', [
				{ name: 'get_board', inputSchema: { required: ['board_id'] } },
				{ name: 'list_items', inputSchema: { required: ['board_id'] } },
			]),
		).toBeNull()
	})

	it('never picks a write', () => {
		expect(pickReadTool('linear', [{ name: 'delete_all', inputSchema: noArgs }])).toBeNull()
	})
})
