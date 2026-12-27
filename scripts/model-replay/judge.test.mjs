import assert from 'node:assert/strict'
import { test } from 'node:test'
import { judge } from './replays.mjs'

test('a run that only reads and ends clean without the required write counts as no tool effect', () => {
	const replay = {
		id: 'x',
		expect: {
			mustRead: ['get_objects'],
			mustWrite: [{ tool: 'update_notification' }],
		},
	}
	const run = {
		calls: [{ tool: 'get_objects', input: {} }],
		texts: [],
		finalText: 'ok',
		turns: 2,
	}
	const readOnly = judge(replay, run, [])
	assert.equal(readOnly.match, false)
	assert.ok(readOnly.reasons.includes('no_tool_effect'))
	assert.ok(readOnly.reasons.includes('expectation_mismatch'))
	const written = judge(replay, run, [{ kind: 'write', tool: 'update_notification', input: {} }])
	assert.equal(written.match, true)
	assert.ok(!written.reasons.includes('no_tool_effect'))
})
