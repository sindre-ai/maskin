import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MAX_INSTRUCTIONS_LENGTH, SERVER_INSTRUCTIONS } from '../server-instructions'
import { CORE_TOOLS } from '../tool-groups'
import { type AliasHarness, startAliasHarness } from './helpers/alias-harness'

// The ten daily tools are the ones every agent should reach for without a search. They must be in
// the core list, and the server instructions and the two example calls teach the rest.
const DAILY_TOOLS = [
	'get_objects',
	'list_objects',
	'create_objects',
	'update_objects',
	'get_comments',
	'create_comment',
	'list_relationships',
	'update_notification',
	'list_sessions',
	'list_actors',
]

type ListedTool = { name: string; description?: string }

describe('daily tools', () => {
	it('are all in the core list every agent sees', () => {
		for (const name of DAILY_TOOLS) {
			expect(CORE_TOOLS.has(name), `${name} is missing from CORE_TOOLS`).toBe(true)
		}
	})

	it('update_objects and create_objects carry an example call in their description', async () => {
		const harness = await startAliasHarness()
		try {
			const tools = (await harness.listTools()) as ListedTool[]
			for (const name of ['update_objects', 'create_objects']) {
				expect(tools.find((t) => t.name === name)?.description).toContain(`Example: ${name}(`)
			}
		} finally {
			await harness.close()
		}
	})
})

describe('server instructions', () => {
	let harness: AliasHarness

	beforeAll(async () => {
		harness = await startAliasHarness()
	})

	afterAll(async () => {
		await harness.close()
	})

	it('are sent to the client at connect', () => {
		expect(harness.client.getInstructions()).toBe(SERVER_INSTRUCTIONS)
	})

	it(`fit in ${MAX_INSTRUCTIONS_LENGTH} characters, under the client's cut`, () => {
		expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(MAX_INSTRUCTIONS_LENGTH)
	})

	it('only name tools that are registered', async () => {
		const registered = new Set((await harness.listTools()).map((t) => t.name))
		const named = SERVER_INSTRUCTIONS.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []
		const unknown = [...new Set(named)].filter(
			(token) =>
				// Field names and wildcards that are not tools.
				!['next_cursor', 'desktop_'].includes(token) &&
				/^(get|list|create|update|delete|set|post|send|pause|resume|stop|ask|connect|request|add|resend|gmail|transcribe|propose|withdraw|mark|traverse|query)_/.test(
					token,
				) &&
				!registered.has(token),
		)
		expect(unknown, 'Instructions name tools that do not exist').toEqual([])
	})
})
