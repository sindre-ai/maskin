import { describe, expect, it } from 'vitest'
import {
	MAX_COUNTED_BYTES,
	countRowsInResponse,
	countRowsInRpcBody,
	countRowsInToolResult,
} from '../../../lib/integrations/count-rows'

const text = (payload: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] })
const NOT_COUNTABLE = { rows: null, empty: null }

describe('countRowsInToolResult', () => {
	it('counts a JSON array', () => {
		expect(countRowsInToolResult(text([1, 2, 3]))).toEqual({ rows: 3, empty: false })
	})

	it('counts the list inside an object, for the usual list names', () => {
		for (const key of ['results', 'items', 'data', 'value', 'messages', 'events', 'sites']) {
			expect(countRowsInToolResult(text({ [key]: [{}, {}], has_more: false })), key).toEqual({
				rows: 2,
				empty: false,
			})
		}
	})

	it('says empty for an empty list, and only then reports zero', () => {
		expect(countRowsInToolResult(text([]))).toEqual({ rows: 0, empty: true })
		expect(countRowsInToolResult(text({ results: [] }))).toEqual({ rows: 0, empty: true })
	})

	it('counts structuredContent first', () => {
		expect(
			countRowsInToolResult({ content: [{ type: 'text', text: 'x' }], structuredContent: [1] }),
		).toEqual({ rows: 1, empty: false })
	})

	it('is not countable for plain text, an object with no list, several text blocks or a non-list', () => {
		expect(countRowsInToolResult({ content: [{ type: 'text', text: 'No results.' }] })).toEqual(
			NOT_COUNTABLE,
		)
		expect(countRowsInToolResult(text({ id: 1, name: 'one record' }))).toEqual(NOT_COUNTABLE)
		expect(countRowsInToolResult(text('a string'))).toEqual(NOT_COUNTABLE)
		expect(
			countRowsInToolResult({
				content: [
					{ type: 'text', text: '[1]' },
					{ type: 'text', text: '[2]' },
				],
			}),
		).toEqual(NOT_COUNTABLE)
		expect(countRowsInToolResult({ content: [] })).toEqual(NOT_COUNTABLE)
		expect(countRowsInToolResult({ content: [{ type: 'image', data: 'x' }] })).toEqual(
			NOT_COUNTABLE,
		)
		expect(countRowsInToolResult(null)).toEqual(NOT_COUNTABLE)
		expect(countRowsInToolResult('x')).toEqual(NOT_COUNTABLE)
	})

	it('is not countable for a failed tool result, even if it holds a list', () => {
		expect(countRowsInToolResult({ isError: true, ...text([1, 2]) })).toEqual(NOT_COUNTABLE)
	})
})

describe('countRowsInRpcBody', () => {
	const rpc = (id: number, result: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result })

	it('reads a JSON answer for the request id', () => {
		expect(countRowsInRpcBody(rpc(4, text([1])), 'application/json', 4)).toEqual({
			rows: 1,
			empty: false,
		})
	})

	it('reads an event stream, skipping notifications and other ids', () => {
		const body = [
			'event: message',
			`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress' })}`,
			'',
			'event: message',
			`data: ${rpc(9, text([1, 2, 3, 4]))}`,
			'',
			'event: message',
			`data: ${rpc(5, text([1, 2]))}`,
			'',
		].join('\n')
		expect(countRowsInRpcBody(body, 'text/event-stream', 5)).toEqual({ rows: 2, empty: false })
	})

	it('is not countable for a body that is not JSON-RPC, or a JSON-RPC error', () => {
		expect(countRowsInRpcBody('<html>', 'text/html', 1)).toEqual(NOT_COUNTABLE)
		expect(
			countRowsInRpcBody(
				JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -1, message: 'x' } }),
				'application/json',
				1,
			),
		).toEqual(NOT_COUNTABLE)
	})
})

describe('countRowsInResponse', () => {
	it('counts a response body', async () => {
		const res = new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: text([1, 2]) }), {
			headers: { 'content-type': 'application/json' },
		})
		expect(await countRowsInResponse(res, 1)).toEqual({ rows: 2, empty: false })
	})

	it('gives up on a body bigger than the limit', async () => {
		const res = new Response('x'.repeat(MAX_COUNTED_BYTES + 1))
		expect(await countRowsInResponse(res, 1)).toEqual(NOT_COUNTABLE)
	})

	it('is not countable when there is no body', async () => {
		expect(await countRowsInResponse(new Response(null), 1)).toEqual(NOT_COUNTABLE)
	})
})
