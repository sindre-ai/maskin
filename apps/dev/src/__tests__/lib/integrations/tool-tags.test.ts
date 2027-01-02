import { describe, expect, it } from 'vitest'
import { classifyTool } from '../../../lib/integrations/tool-kinds'
import { nameWords, tagTool } from '../../../lib/integrations/tool-tags'

const tag = (name: string, extra: { description?: string; annotations?: object } = {}) =>
	tagTool({ provider: 'custom-mcp', name, ...extra })

describe('nameWords', () => {
	it('cuts a name at underscores, hyphens, dots and capitals and drops a fan-out prefix', () => {
		expect(nameWords('acc__publish_post')).toEqual(['publish', 'post'])
		expect(nameWords('CreateFinanceVoucher')).toEqual(['create', 'finance', 'voucher'])
		expect(nameWords('list-open.issues')).toEqual(['list', 'open', 'issues'])
	})
})

describe('tagTool', () => {
	it.each([
		['get_transcript', 'read', 'read'],
		['list_meetings', 'read', 'read'],
		['search_calls', 'read', 'read'],
		['update_note', 'change', 'ask'],
		['create_task', 'change', 'ask'],
		['send_message', 'send', 'ask'],
		['publish_post', 'send', 'ask'],
		['pay_invoice', 'spend', 'ask'],
		['refund_charge', 'spend', 'ask'],
		['sync_status_page', 'change', 'ask'],
		['delete_meeting', 'delete', 'ask'],
		['remove_member', 'delete', 'ask'],
	])('tags %s as %s and starts it at %s', (name, expectedTag, rung) => {
		const result = tag(name)
		expect(result.tag).toBe(expectedTag)
		expect(result.rung).toBe(rung)
	})

	it('lets the strictest word win', () => {
		expect(tag('list_and_delete').tag).toBe('delete')
		expect(tag('get_or_create_label').tag).toBe('change')
		expect(tag('send_and_charge').tag).toBe('spend')
	})

	it('starts a tool it cannot place at Off', () => {
		expect(tag('frobnicate')).toMatchObject({ tag: null, rung: 'off' })
	})

	it('starts a tool whose name says read but the old sorter calls a write at Off', () => {
		expect(classifyTool('custom-mcp', 'get_post')).toBe('write')
		expect(tag('get_post')).toMatchObject({ tag: null, rung: 'off' })
	})

	it('takes a write tag from the first word of the description, never a read', () => {
		expect(tag('do_it', { description: 'Sends a reply to the thread.' })).toMatchObject({
			tag: 'send',
			rung: 'ask',
		})
		expect(tag('do_it', { description: 'Deletes the file.' }).tag).toBe('delete')
		expect(tag('do_it', { description: 'Returns the list of files.' })).toMatchObject({
			tag: null,
			rung: 'off',
		})
	})

	it('lets a description tighten a read name', () => {
		expect(tag('get_report', { description: 'Deletes the report after reading it.' }).tag).toBe(
			'delete',
		)
	})

	it('does not read a word deeper in the description', () => {
		expect(tag('get_report', { description: 'Gets the list of deleted reports.' })).toMatchObject({
			tag: 'read',
			rung: 'read',
		})
	})

	it('tags a destructive hint as delete and never lets a read-only hint open a write name', () => {
		expect(tag('do_it', { annotations: { destructiveHint: true } }).tag).toBe('delete')
		expect(tag('update_note', { annotations: { readOnlyHint: true } }).tag).toBe('change')
	})

	it('believes a read-only hint only for a tool with no write word', () => {
		expect(tag('frobnicate', { annotations: { readOnlyHint: true } })).toMatchObject({
			tag: 'read',
			rung: 'read',
		})
	})

	it('uses the curated list for our own providers', () => {
		expect(tagTool({ provider: 'slack', name: 'slack_conversations_info' })).toMatchObject({
			tag: 'read',
			rung: 'read',
		})
	})

	it('never starts above the old sorter: a Read start needs a read from the sorter', () => {
		const names = [
			'get_a',
			'list_b',
			'get_post',
			'get_comment',
			'list_orders',
			'get_order',
			'get_or_create_x',
			'list_and_delete',
			'find_user',
			'fetch_invoice',
			'query_rows',
			'describe_table',
			'show_page',
			'view_log',
			'count_items',
			'lookup_id',
			'retrieve_doc',
			'download_file',
			'read_note',
			'search_calls',
			'frobnicate',
			'sync_data',
			'run_report',
			'set_flag',
			'open_issue',
			'get_open_issues',
			'list_charges',
			'get_transfer',
			'get_subscription',
			'x__get_share',
		]
		for (const name of names) {
			for (const annotations of [undefined, { readOnlyHint: true }, { destructiveHint: true }]) {
				const result = tagTool({ provider: 'custom-mcp', name, annotations })
				if (result.rung === 'read') {
					expect(
						classifyTool('custom-mcp', name, annotations),
						`${name} ${JSON.stringify(annotations)}`,
					).toBe('read')
				}
				if (classifyTool('custom-mcp', name, annotations) === 'write') {
					expect(result.tag, name).not.toBe('read')
				}
			}
		}
	})
})
