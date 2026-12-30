import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { createMcpServer } from '../server'

// The tool list as a client receives it: a real server and client over a linked in-memory pair,
// the tools array from tools/list serialised and counted in bytes. Measured 22 Nov 2026:
// 217,879 bytes for 123 tools (300,751 on main before the bet). The Lighter Maskin tool replies
// bet wins under 220 KB; this budget keeps 1 KB of room under 219 KB. Raise it on purpose, with
// the new size in the PR, never to make a red test green.
// Raised 26 Nov 2026 for the three Gmail mail tools: 222,605 bytes with their first wording,
// about 1,100 fewer after trimming it.
// Raised 27 Nov 2026 for the two native Google Calendar read tools: 224,364 bytes after trimming
// their wording.
// Raised 1 Dec 2026 for loop_ids (flow membership) in trigger conditions: 225,062 bytes after
// trimming the create_trigger and update_trigger wording, about 600 fewer than the first draft.
// Raised 2 Dec 2026 for four list_objects filters (empty, not empty, older than N days, number
// compare): 226,766 bytes after trimming their wording.
// Raised 3 Dec 2026 for expected_updated_at on update_objects (stale-save guard): 226,273 bytes
// after trimming the wording, about 190 fewer than the first draft.
// Raised 4 Dec 2026 for full_reply, events_limit, events_since and since (lean thread reads):
// 226,953 bytes after trimming the wording to a few words each.
// Raised 5 Dec 2026 when the filter bet branch met main: both sets of additions together, estimated
// at 228,657 bytes from the two measured raises (not measured by running the test).
// Raised 6 Dec 2026 for the archive_chat tool: 229,139 bytes (measured) after trimming its
// wording, about 240 fewer than the first draft (229,379).
// Raised 6 Dec 2026 for the submit_check_result tool: 230,651 bytes (measured) after trimming its
// wording and dropping the per-field descriptions, about 600 fewer than the first draft (231,246).
// Raised 8 Dec 2026 for the reject_draft_from_chat tool: about 1,200 bytes (estimated, not measured by
// running the test), on top of 230,651.
// Raised 9 Dec 2026 for the get_daily_digest tool: estimated at about 750 bytes, not yet measured, on top
// of the reject_draft_from_chat budget above.
// Raised 6 Dec 2026 when the model bet branch met main: the model input on create_trigger,
// update_trigger, create_sub_chat, create_chat and schedule_next_step on top of main's measured size.
// Estimated at 230,686 bytes (main's measured size plus the model bet's measured 1,547), not measured by running the test.
// Raised 7 Dec 2026 for the bulk_update_objects tool and metadata_fields on list_objects:
// 233,617 bytes measured by CI on the PR branch, about 400 of room for the query_data filter lists
// now being separate schemas (no $ref).
// Raised 8 Dec 2026 when the access levels bet branch met main: the same additions as the character
// budget (about 2,600 bytes) on top of main's 233,617. Estimated, not measured by running the test.
// Raised 13 Dec 2026 when the mandates bet branch met main: both bets' raises added together (main's WIRE_TOOL_LIST_BUDGET plus the mandates bet's own raises over their shared base). Estimated, not measured by running the test.
// Raised 15 Dec 2026 for the desktop_recreate tool (admin reset of a stuck agent computer): 238,035
// bytes measured by running the test on the PR branch.
// Raised 19 Dec 2026 for the mandates bet branch meeting main again: set from both measured raises
// over their shared 233,617 base (the bet's and main's desktop_recreate). No fresh size read was
// taken; the test passes at this number when run on the merged head.
// Re-set 20 Dec 2026 at the chat redesign merge: main's number already leaves room for the branch's
// one extra field (sources) on post_conversation_message, so the merged list stays under it.
// Raised 24 Dec 2026 for the metadata_date filter on query_data and the query: target source:
// 245,561 bytes measured here on the PR branch, so the budget is 245,800.
// Raised 25 Dec 2026 on the period picker bet branch, where those two raises met: 245,907 bytes
// measured by running this test on the bet branch head, so the budget is 246,200.
// Raised 25 Dec 2026 for the end-state list on register_end_state: 246,360 bytes measured by CI on
// the PR branch (453 over main's 245,907), so the budget is 246,600.
// Raised 26 Dec 2026 where the binary upload bet met main: the guard PR's create_file and update_file
// params (expected_size_bytes, expected_sha256, allow_shrink) on top of main's iCloud mail raise.
// 248,086 bytes measured on the merged list, so the budget is 248,300 (not the two raises added).
// Raised 26 Dec 2026 for waits_for on the three next-step tools (about 250 bytes each, estimated):
// main's 248,300 plus 800, so 249,100.
// Raised 26 Dec 2026 for the list_work and get_work tools: about 1,700 bytes (tool list plus names),
// estimated and not measured by running this test, on top of main's 249,100, so 250,800.
// Raised 28 Dec 2026 when the judge bet branch met main (report_work next to list_work, get_work and
// register_end_state): 251,794 bytes measured by running this test on the merged head.
// Raised 29 Dec 2026 for action_kind, handler and handler_settings on create_trigger and update_trigger:
// about 252,700 bytes on the PR branch (252,801 before trimming the wording), so the budget is 253,000.
// Raised 30 Dec 2026 when the Prospekt bet branch met main again: main's 253,000 plus the two firm tools
// (about 3,700 bytes, estimated, not measured by running the test), so 256,700. CI's first read sets the final number.
const WIRE_TOOL_LIST_BUDGET = 256_700

describe('tool list on the wire', () => {
	it('stays under its byte budget', async () => {
		const server = createMcpServer({
			apiBaseUrl: 'http://localhost:3000',
			apiKey: 'ank_testkey',
			defaultWorkspaceId: '00000000-0000-0000-0000-0000000000aa',
			telemetrySink: () => {},
		})
		const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
		const client = new Client({ name: 'tool-list-wire-budget', version: '1' })
		await Promise.all([server.connect(serverSide), client.connect(clientSide)])
		try {
			const { tools } = await client.listTools()
			const bytes = Buffer.byteLength(JSON.stringify(tools))
			expect(tools.length).toBeGreaterThan(100)
			expect(
				bytes,
				`tool list is ${bytes} bytes on the wire, budget ${WIRE_TOOL_LIST_BUDGET}`,
			).toBeLessThan(WIRE_TOOL_LIST_BUDGET)
		} finally {
			await client.close()
			await server.close()
		}
	})
})
