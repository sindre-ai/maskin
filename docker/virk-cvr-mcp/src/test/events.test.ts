import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanIds, eventProperties, posthogSink } from '../events.js'

const SESSION = '11111111-2222-3333-4444-555555555555'
const ACTOR = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

test('event: the data properties are exactly call, ok, source, session_id, actor_id', () => {
	const props = eventProperties(
		{ call: 'get_company', ok: true, source: 'virk_cvr' },
		{ session_id: SESSION, actor_id: ACTOR },
	)
	const { surface, actor_type, emitted_from, $process_person_profile, ...data } = props
	assert.deepEqual(Object.keys(data).sort(), ['actor_id', 'call', 'ok', 'session_id', 'source'])
	assert.equal(surface, 'backend')
	assert.equal(actor_type, 'agent')
	assert.equal(emitted_from, 'virk_cvr_mcp')
	assert.equal($process_person_profile, false)
})

test('event: ids that are not UUIDs are dropped, so no text can ride along', () => {
	assert.deepEqual(cleanIds({ session_id: '12345678', actor_id: 'Anna Hansen' }), {
		session_id: undefined,
		actor_id: undefined,
	})
	const props = eventProperties({ call: 'find_companies', ok: false, source: 'virk_cvr' }, {})
	assert.equal('session_id' in props, false)
	assert.equal('actor_id' in props, false)
})

test('event: sent to PostHog capture with the event name, and off without a key', async () => {
	const sent: { url: string; body: Record<string, unknown> }[] = []
	const fake = (async (url: string, init: RequestInit) => {
		sent.push({ url, body: JSON.parse(String(init.body)) })
		return new Response('{}')
	}) as unknown as typeof fetch
	posthogSink({ posthogKey: '', posthogHost: 'https://ph.test' }, fake)(
		{ call: 'get_company', ok: true, source: 'virk_cvr' },
		{},
	)
	assert.equal(sent.length, 0)
	posthogSink({ posthogKey: 'phc_x', posthogHost: 'https://ph.test' }, fake)(
		{ call: 'get_company', ok: true, source: 'virk_cvr' },
		{ actor_id: ACTOR },
	)
	assert.equal(sent.length, 1)
	assert.equal(sent[0]?.url, 'https://ph.test/capture/')
	assert.equal(sent[0]?.body.event, 'register_lookup_completed')
	assert.equal(sent[0]?.body.distinct_id, ACTOR)
})
