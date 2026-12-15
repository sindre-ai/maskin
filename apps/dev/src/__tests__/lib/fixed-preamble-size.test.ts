import { readFileSync, writeFileSync } from 'node:fs'
import { createMcpServer } from '@maskin/mcp'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { approximatePromptTokens } from '../../lib/analytics/agent-session-events'
import { HANDOFF_PROOF_BLOCK } from '../../lib/handoff-rule'
import { MISSING_TOOL_BLOCK } from '../../lib/integrations/access-preamble'
import { MASKIN_IDENTITY_PREAMBLE } from '../../services/session-manager'
import { buildWorkspaceStartupBlock } from '../../services/workspace-briefing'

// Every agent session starts with text our code controls: the startup block, the fixed rule
// blocks, the identity preamble and the Maskin tool list. This test records the size of each
// in a fixture, so a change that makes the fixed start of every session heavier is a reviewed
// decision and not an accident. It measures only these parts, not a whole first call, which
// varies by thousands of tokens between identical sessions.
//
// To accept a change after review, regenerate the fixture and commit it with the change:
const REGENERATE_COMMAND =
	'UPDATE_FIXED_PREAMBLE_FIXTURE=1 pnpm --filter @maskin/dev exec vitest run src/__tests__/lib/fixed-preamble-size.test.ts'

const FIXTURE_URL = new URL('../fixtures/fixed-preamble-size.json', import.meta.url)

// A part fails when it grows by more than this share of its fixture size, or by more than this
// many characters, whichever it passes first.
const MAX_GROWTH_RATIO = 0.03
const MAX_GROWTH_CHARS = 500

const WORKSPACE_ID = '00000000-0000-0000-0000-0000000000aa'
const FRONTEND_URL = 'https://maskin.io'

interface PartSize {
	chars: number
	approx_tokens: number
}

interface Fixture {
	parts: Record<string, PartSize>
	tools: { count: number; names: string[] }
}

function size(text: string): PartSize {
	return { chars: text.length, approx_tokens: approximatePromptTokens(text) }
}

/** The tool list as an agent receives it: tools/list over a real server and client. */
async function listMaskinTools() {
	const server = createMcpServer({
		apiBaseUrl: 'http://localhost:3000',
		apiKey: 'ank_testkey',
		defaultWorkspaceId: WORKSPACE_ID,
		telemetrySink: () => {},
	})
	const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
	const client = new Client({ name: 'fixed-preamble-size', version: '1' })
	await Promise.all([server.connect(serverSide), client.connect(clientSide)])
	try {
		const { tools } = await client.listTools()
		return tools
	} finally {
		await client.close()
		await server.close()
	}
}

async function measure(): Promise<Fixture> {
	const tools = await listMaskinTools()
	const startup = { workspaceId: WORKSPACE_ID, frontendUrl: FRONTEND_URL }
	return {
		parts: {
			startup_block_interactive: size(
				buildWorkspaceStartupBlock({ ...startup, interactive: true }),
			),
			startup_block_unwatched: size(buildWorkspaceStartupBlock({ ...startup, interactive: false })),
			missing_tool_block: size(MISSING_TOOL_BLOCK),
			handoff_proof_block: size(HANDOFF_PROOF_BLOCK),
			identity_preamble: size(MASKIN_IDENTITY_PREAMBLE),
			tool_list: size(JSON.stringify(tools)),
		},
		tools: { count: tools.length, names: tools.map((tool) => tool.name).sort() },
	}
}

/** Compare a fresh measurement with the fixture. `failures` fail the test, `notes` only warn. */
function compareToFixture(
	fixture: Fixture,
	current: Fixture,
): { failures: string[]; notes: string[] } {
	const failures: string[] = []
	const notes: string[] = []

	for (const [part, now] of Object.entries(current.parts)) {
		const before = fixture.parts[part]
		if (!before) {
			failures.push(`${part} is new and has no fixture entry (${now.chars} characters).`)
			continue
		}
		const grew = now.chars - before.chars
		const share = before.chars === 0 ? Number.POSITIVE_INFINITY : grew / before.chars
		if (grew > MAX_GROWTH_CHARS || share > MAX_GROWTH_RATIO) {
			failures.push(
				`${part} grew by ${grew} characters (${(share * 100).toFixed(1)} percent, about ${now.approx_tokens - before.approx_tokens} tokens): ${before.chars} in the fixture, ${now.chars} now. The limit is ${MAX_GROWTH_RATIO * 100} percent or ${MAX_GROWTH_CHARS} characters.`,
			)
		} else if (grew < 0) {
			notes.push(
				`${part} shrank by ${-grew} characters (${before.chars} to ${now.chars}). Refresh the fixture so the saving counts.`,
			)
		}
	}
	for (const part of Object.keys(fixture.parts)) {
		if (!current.parts[part]) failures.push(`${part} is in the fixture but no longer measured.`)
	}

	const fixtureNames = new Set(fixture.tools.names)
	const currentNames = new Set(current.tools.names)
	const added = current.tools.names.filter((name) => !fixtureNames.has(name))
	const removed = fixture.tools.names.filter((name) => !currentNames.has(name))
	if (added.length > 0) failures.push(`Tools added to the Maskin tool list: ${added.join(', ')}.`)
	if (removed.length > 0) {
		failures.push(`Tools removed from the Maskin tool list: ${removed.join(', ')}.`)
	}

	return { failures, notes }
}

describe('fixed agent preamble size', () => {
	it('stays within the reviewed fixture', async () => {
		const current = await measure()

		if (process.env.UPDATE_FIXED_PREAMBLE_FIXTURE === '1') {
			writeFileSync(FIXTURE_URL, `${JSON.stringify(current, null, '\t')}\n`)
			return
		}

		const fixture = JSON.parse(readFileSync(FIXTURE_URL, 'utf8')) as Fixture
		const { failures, notes } = compareToFixture(fixture, current)

		if (notes.length > 0) {
			console.warn(`${notes.join('\n')}\nRegenerate it with: ${REGENERATE_COMMAND}`)
		}
		expect(
			failures,
			`The fixed start of every agent session changed.\n${failures.join('\n')}\nIf this is intended, review the size change, then regenerate the fixture and commit it: ${REGENERATE_COMMAND}`,
		).toEqual([])
	})

	it('flags growth past the limit, tool changes and shrinkage', () => {
		const part = (chars: number): PartSize => ({ chars, approx_tokens: Math.ceil(chars / 4) })
		const base: Fixture = {
			parts: { small: part(1000), big: part(100_000) },
			tools: { count: 2, names: ['a', 'b'] },
		}
		const same = structuredClone(base)
		expect(compareToFixture(base, same)).toEqual({ failures: [], notes: [] })

		const grown = structuredClone(base)
		grown.parts.small = part(1031)
		expect(compareToFixture(base, grown).failures).toHaveLength(1)
		grown.parts.small = part(1030)
		expect(compareToFixture(base, grown).failures).toHaveLength(0)
		grown.parts.big = part(100_501)
		expect(compareToFixture(base, grown).failures[0]).toContain('big grew by 501 characters')

		const changedTools = structuredClone(base)
		changedTools.tools.names = ['a', 'c']
		const result = compareToFixture(base, changedTools)
		expect(result.failures).toEqual([
			'Tools added to the Maskin tool list: c.',
			'Tools removed from the Maskin tool list: b.',
		])

		const shrunk = structuredClone(base)
		shrunk.parts.big = part(90_000)
		const shrinkResult = compareToFixture(base, shrunk)
		expect(shrinkResult.failures).toEqual([])
		expect(shrinkResult.notes[0]).toContain('big shrank by 10000 characters')
	})
})
