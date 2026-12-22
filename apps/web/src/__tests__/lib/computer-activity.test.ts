import type { SessionLogResponse } from '@/lib/api'
import { computerActivityRows } from '@/lib/computer-activity'
import { describe, expect, it } from 'vitest'

const toolUse = (id: number, name: string, input: unknown, at = '2026-12-05T20:30:00.000Z') =>
	({
		id,
		sessionId: 's1',
		stream: 'stdout',
		createdAt: at,
		content: JSON.stringify({
			type: 'assistant',
			message: { id: `m${id}`, content: [{ type: 'tool_use', id: `t${id}`, name, input }] },
		}),
	}) satisfies SessionLogResponse

describe('computerActivityRows()', () => {
	it('lists a command on the agent’s computer with what it was given', () => {
		const rows = computerActivityRows([
			toolUse(1, 'mcp__maskin__desktop_run', { command: 'curl -s leads.csv | head' }),
		])
		expect(rows).toEqual([
			{
				id: '1-0',
				kind: 'command',
				sentence: 'Ran a command',
				detail: 'curl -s leads.csv | head',
				at: '2026-12-05T20:30:00.000Z',
			},
		])
	})

	it('lists a shell command and a file read, oldest first', () => {
		const rows = computerActivityRows([
			toolUse(1, 'Bash', { command: 'ls' }),
			toolUse(2, 'Read', { file_path: '/home/agent/leads.csv' }),
		])
		expect(rows.map((r) => [r.kind, r.sentence, r.detail])).toEqual([
			['command', 'Ran a command', 'ls'],
			['file', 'Read a file', '/home/agent/leads.csv'],
		])
	})

	it('leaves out every other tool, and calls with no command or path', () => {
		const rows = computerActivityRows([
			toolUse(1, 'mcp__maskin__desktop_click', { x: 1, y: 2 }),
			toolUse(2, 'mcp__maskin__list_objects', {}),
			toolUse(3, 'Bash', {}),
			toolUse(4, 'Read', { file_path: '  ' }),
		])
		expect(rows).toEqual([])
	})

	it('puts a long multi-line command on one cut line', () => {
		const [row] = computerActivityRows([
			toolUse(1, 'Bash', { command: `echo one\n  echo two\n${'x'.repeat(400)}` }),
		])
		expect(row.detail.startsWith('echo one echo two xxx')).toBe(true)
		expect(row.detail.length).toBe(200)
		expect(row.detail.endsWith('…')).toBe(true)
	})

	it('ignores stderr and rows that are not tool calls', () => {
		const rows = computerActivityRows([
			{ ...toolUse(1, 'Bash', { command: 'ls' }), stream: 'stderr' },
			{
				id: 2,
				sessionId: 's1',
				stream: 'stdout',
				createdAt: null,
				content: JSON.stringify({
					type: 'assistant',
					message: { content: [{ type: 'text', text: 'hi' }] },
				}),
			},
		])
		expect(rows).toEqual([])
	})
})
