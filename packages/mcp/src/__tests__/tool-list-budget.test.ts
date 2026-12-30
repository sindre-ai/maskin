import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

// Same mock scaffold as surface-pin.test.ts: createMcpServer runs with no side
// effects and the registered definitions are the ground truth for tools/list.
vi.mock('@modelcontextprotocol/ext-apps/server', () => ({
	registerAppTool: vi.fn(),
	registerAppResource: vi.fn(),
	RESOURCE_MIME_TYPE: 'text/html',
}))
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
	McpServer: vi.fn().mockImplementation(() => ({ registerResource: vi.fn(), connect: vi.fn() })),
	ResourceTemplate: vi.fn().mockImplementation(() => ({})),
}))
vi.mock('node:fs', () => ({
	readFileSync: vi.fn().mockReturnValue('<html>mock</html>'),
}))

const wsId = '00000000-0000-0000-0000-0000000000aa'

// Measured 22 Nov 2026: 199,261 characters for 123 tools (name, title, description, JSON input
// schema and annotations of every tool, the same way the SDK builds tools/list). It leaves out
// the execution flag and _meta the wire list adds, which tool-list-wire-budget.test.ts counts.
// The budget leaves a little room, so a new tool is fine but a doubling is not. Raise it
// on purpose, with the new size in the PR, never to make a red test green.
// Raised 26 Nov 2026 for the three Gmail mail tools (search, read thread, change labels):
// 203,748 characters with their first wording, about 1,100 fewer after trimming it.
// Raised 27 Nov 2026 for the two native Google Calendar read tools: 205,326 characters after
// trimming their wording.
// Raised 1 Dec 2026 for loop_ids (flow membership) in trigger conditions: 206,024 characters
// after trimming the create_trigger and update_trigger wording, about 600 fewer than the first draft.
// Raised 2 Dec 2026 for four list_objects filters (empty, not empty, older than N days, number
// compare), the same filters a cron scope takes: 207,728 characters after trimming their wording.
// Raised 3 Dec 2026 for expected_updated_at on update_objects (stale-save guard): 207,235 characters
// after trimming the wording, about 190 fewer than the first draft.
// Raised 4 Dec 2026 for full_reply, events_limit, events_since and since (lean thread reads):
// 207,915 characters after trimming the wording to a few words each.
// Raised 5 Dec 2026 when the filter bet branch met main: both sets of additions together, estimated
// at 209,619 characters from the two measured raises (not measured by running the test).
// Raised 6 Dec 2026 for the archive_chat tool: 209,854 characters (measured) after trimming its
// wording, about 240 fewer than the first draft (210,094).
// Raised 6 Dec 2026 for the submit_check_result tool: 211,285 characters (measured) after trimming
// its wording and dropping the per-field descriptions, about 600 fewer than the first draft (211,880).
// Raised 8 Dec 2026 for the reject_draft_from_chat tool: about 1,020 characters (computed by hand, not
// measured by running the test), on top of 211,285.
// Raised 9 Dec 2026 for the get_daily_digest tool (read-only, two arguments): estimated at about
// 650 characters, not yet measured; CI's first red or green on this test sets the final number.
// Raised 6 Dec 2026 when the model bet branch met main: the model input on create_trigger,
// update_trigger, create_sub_chat, create_chat and schedule_next_step on top of main's measured size.
// Estimated at 211,401 characters (main's measured size plus the model bet's measured 1,547), not measured by running the test.
// Raised 7 Dec 2026 for the bulk_update_objects tool and metadata_fields on list_objects:
// 214,076 characters measured by CI on the PR branch, so 2,675 more than the 211,401 before it.
// The budget leaves about 400 for the query_data filter lists now being separate schemas (no $ref).
// Raised 8 Dec 2026 when the access levels bet branch met main: the Read, Draft and Full wording,
// the action groups and the request_integration_owner tool (about 2,500 characters, measured on the bet
// branch as 209,038 against a 206,5xx base), on top of main's 214,076. Estimated, not measured by running the test.
// Raised 13 Dec 2026 when the mandates bet branch met main: both bets' raises added together (main's TOOL_LIST_BUDGET plus the mandates bet's own raises over their shared base). CI measured the merged list at 220,118 characters, so the budget is 220,300.
// Raised 15 Dec 2026 for the desktop_recreate tool (admin reset of a stuck agent computer): 218,245
// characters measured by running the test on the PR branch, about 1,250 of them the new tool's wording.
// Raised 19 Dec 2026 for the mandates bet branch meeting main again: set from both measured raises
// over their shared 214,076 base (the bet's 6,042 and main's desktop_recreate 4,169). No fresh size
// read was taken; the test passes at this number when run on the merged head.
// Re-set 20 Dec 2026 at the chat redesign merge: main's number already leaves room for the branch's
// one extra field (sources) on post_conversation_message, so the merged list stays under it.
// Raised 23 Dec 2026 for similar_items wording and possible_duplicate_of on create_objects:
// 224,759 characters measured by CI on the PR branch, so the budget is 225,000.
// Raised 24 Dec 2026 for period_unit on update_loop targets (the wording of the targets argument):
// 225,105 characters measured by CI on the PR branch, so the budget is 225,300.
// Raised again 24 Dec 2026 for the metadata_date filter on query_data (a date field inside an item) and
// the query: target source: 225,365 characters measured on that PR branch before period_unit landed
// (about 111 more with it), so the budget is 225,600.
// Raised 25 Dec 2026 on the period picker bet branch, where those two raises met: 225,711 characters
// measured by running this test on the bet branch head, so the budget is 226,000.
// Raised 25 Dec 2026 for the end-state list: register_end_state takes a kind, a work list and an
// objects count. 226,164 characters measured by CI on the PR branch (453 over main's 225,711), so
// the budget is 226,400.
// Raised 26 Dec 2026 where the binary upload bet met main: the guard PR added expected_size_bytes,
// expected_sha256 and allow_shrink to create_file and update_file (+1,602 characters over main's
// 226,164), so about 227,766 on the merged list. Budget 228,000, set from the measured wire size
// (248,086 bytes) and the guard's own measured delta, not from adding the two raises.
// Raised 26 Dec 2026 for waits_for on set_next_step, update_next_step and schedule_next_step (about
// 200 characters of wording each, estimated): main's 228,000 plus 600, so 228,600.
// Raised 26 Dec 2026 for the list_work and get_work tools (read-only, short wording): about 1,440
// characters measured on a stand-alone copy of their two schemas, not by running this test, on top of
// main's 228,600, so 230,100. CI's first read sets the final number.
// Raised 28 Dec 2026 when the judge bet branch met main (report_work next to list_work, get_work and
// register_end_state): 231,384 characters measured by running this test on the merged head.
// Raised 29 Dec 2026 for action_kind, handler and handler_settings on create_trigger and update_trigger:
// about 232,300 characters measured by running this test on the PR branch (232,391 before trimming the wording), so the budget is 232,500.
// Raised 30 Dec 2026 when the Prospekt bet branch met main again: main's 232,500 plus the two firm tools
// (about 3,700 characters, estimated, not measured by running the test), so 236,200. CI's first read sets the final number.
const TOOL_LIST_BUDGET = 236_200
const PER_TOOL_BUDGET: Record<string, number> = {
	create_comment: 12_100,
	post_conversation_message: 7_000,
}

describe('tool list budget', () => {
	let sizes: Map<string, number>
	let inputShapes: Map<string, z.ZodRawShape>

	beforeEach(async () => {
		vi.clearAllMocks()
		vi.resetModules()
		sizes = new Map()
		inputShapes = new Map()

		const { registerAppTool } = await import('@modelcontextprotocol/ext-apps/server')
		const { normalizeObjectSchema } = await import('@modelcontextprotocol/sdk/server/zod-compat.js')
		const { toJsonSchemaCompat } = await import(
			'@modelcontextprotocol/sdk/server/zod-json-schema-compat.js'
		)
		vi.mocked(registerAppTool).mockImplementation((_server, name, definition) => {
			const def = definition as Record<string, unknown>
			const obj = def.inputSchema ? normalizeObjectSchema(def.inputSchema) : undefined
			const inputSchema = obj
				? toJsonSchemaCompat(obj, { strictUnions: true, pipeStrategy: 'input' })
				: { type: 'object', properties: {} }
			sizes.set(
				name as string,
				JSON.stringify({
					title: def.title,
					description: def.description,
					inputSchema,
					annotations: def.annotations,
				}).length,
			)
			inputShapes.set(name as string, (def.inputSchema ?? {}) as z.ZodRawShape)
		})

		const { createMcpServer } = await import('../server')
		createMcpServer({
			apiBaseUrl: 'http://localhost:3000',
			apiKey: 'ank_testkey',
			defaultWorkspaceId: wsId,
			telemetrySink: () => {},
		})
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('keeps the whole tool list under its size budget', () => {
		const total = [...sizes.values()].reduce((a, b) => a + b, 0)
		expect(sizes.size).toBeGreaterThan(100)
		expect(total, `tool list is ${total} characters, budget ${TOOL_LIST_BUDGET}`).toBeLessThan(
			TOOL_LIST_BUDGET,
		)
	})

	it('keeps the two heaviest tools under their own budget', () => {
		for (const [tool, budget] of Object.entries(PER_TOOL_BUDGET)) {
			const size = sizes.get(tool) ?? 0
			expect(size, `${tool} is ${size} characters, budget ${budget}`).toBeLessThan(budget)
		}
	})

	describe('post_conversation_message metadata', () => {
		const parse = (metadata: unknown) =>
			z.object(inputShapes.get('post_conversation_message') ?? {}).safeParse({
				conversation_id: wsId,
				content: 'hi',
				metadata,
			})

		it('still accepts the keys an agent writes', () => {
			const result = parse({
				mentions: [wsId],
				context_objects: [{ id: wsId, title: 'A bet', type: 'bet' }],
				attachments: [{ file_id: wsId, name: 'a.txt' }],
			})
			expect(result.success).toBe(true)
		})

		it('still passes a card key through, so the handler can reject it by name', () => {
			const result = parse({ integration_connect: { provider: 'linear' } })
			expect(result.success).toBe(true)
			const data = result.success ? (result.data as { metadata?: Record<string, unknown> }) : null
			expect(data?.metadata).toHaveProperty('integration_connect')
		})

		it('still rejects a malformed key an agent writes', () => {
			expect(parse({ mentions: ['not-a-uuid'] }).success).toBe(false)
		})
	})
})
