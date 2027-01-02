import type { Database } from '@maskin/db'
import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { row } from '../mandates/helpers'

vi.mock('../../../lib/mandates/resolver', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/mandates/resolver')>()),
	...(await import('../mandates/resolver-mocks')).noProtections,
}))
vi.mock('../../../lib/mandates/record', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/mandates/record')>()),
	...(await import('../mandates/resolver-mocks')).noRecords,
}))
vi.mock('../../../lib/events/record-event', () => ({ recordEvent: vi.fn(async () => {}) }))
vi.mock('../../../lib/analytics/integration-events', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/analytics/integration-events')>()),
	trackIntegrationToolCalled: vi.fn(),
}))

const loadMandateRows = vi.fn()
vi.mock('@mandat/api/store', () => ({ loadCapabilityGrants: vi.fn(async () => []) }))
// These cases use a workspace that has not moved to grants, so the gate reads the old rules.
vi.mock('../../../lib/mandates/moved-marker', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/mandates/moved-marker')>()),
	readsGrants: async () => false,
}))
vi.mock('../../../lib/mandates/rows', () => ({
	loadMandateRows: (...a: unknown[]) => loadMandateRows(...a),
}))

const holdOutsideFlow = vi.fn()
const checkPilotHold = vi.fn()
vi.mock('../../../lib/pilot-hold', () => ({
	holdOutsideFlow: (...a: unknown[]) => holdOutsideFlow(...a),
	checkPilotHold: (...a: unknown[]) => checkPilotHold(...a),
}))

// Rehearsal is its own gate, covered by its own tests: here it is switched off, so these cases
// pin the rule and pilot paths only.
vi.mock('../../../lib/rehearsal/capture', () => ({
	rehearseTool: async () => ({ recorded: false }),
	rehearseSend: async () => ({ recorded: false }),
	RehearsalCapped: class extends Error {},
	RehearsalUnavailable: class extends Error {},
}))

const decideSend = vi.fn()
vi.mock('../../../lib/send-gate', () => ({
	decideSend: (...a: unknown[]) => decideSend(...a),
	pilotIsReason: vi.fn(async () => false),
}))

import { flatLevels } from '../../../lib/integrations/agent-access'
import { CUSTOM_MCP_PROVIDER } from '../../../lib/integrations/custom-mcp'
import { toolRowKind } from '../../../lib/mandates/tool-call'
import { type ProxyContext, proxyMcp } from '../../../routes/integrations-gateway'

const SESSION = '5b0d2f0e-9a5c-4a53-9b3a-1c2d3e4f5a6b'
const HOLD_MESSAGE = 'A rule in this workspace asks a person first. A card is waiting.'

type Env = {
	Variables: { db: Database; apiKeySessionId?: string | null; actorType?: string }
}

let fetchMock: ReturnType<typeof vi.fn>

/** proxyMcp behind a bare route, as the gateway and the custom server route call it. */
function appFor(
	over: Partial<ProxyContext>,
	sessionId: string | null = SESSION,
	actorType = 'agent',
) {
	const app = new Hono<Env>()
	app.post('/gateway', async (c) => {
		c.set('db', {} as Database)
		c.set('apiKeySessionId', sessionId)
		c.set('actorType', actorType)
		return proxyMcp(c, {
			workspaceId: 'ws-1',
			actorId: 'agent-1',
			provider: 'stripe',
			label: 'Stripe',
			integrationId: 'int-1',
			levels: flatLevels('read_write', 'stripe'),
			cacheKey: 'ws-1:int-1',
			upstreamUrl: 'https://upstream.example/mcp',
			upstreamHeaders: async () => ({ authorization: 'Bearer provider-token' }),
			...over,
		})
	})
	return app
}

async function callTool(
	app: ReturnType<typeof appFor>,
	name: string,
	args: Record<string, unknown> = {},
) {
	const res = await app.request('/gateway', {
		method: 'POST',
		headers: { 'content-type': 'application/json', accept: 'application/json' },
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: { name, arguments: args },
		}),
	})
	return (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
}

const reachedUpstream = () => fetchMock.mock.calls.length > 0

beforeEach(() => {
	loadMandateRows.mockReset().mockResolvedValue([])
	holdOutsideFlow.mockReset().mockResolvedValue({ held: true, message: HOLD_MESSAGE })
	checkPilotHold.mockReset().mockResolvedValue({ held: false })
	decideSend.mockReset().mockResolvedValue('send_now')
	fetchMock = vi.fn(
		async () =>
			new Response(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					result: { content: [{ type: 'text', text: 'ok' }] },
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			),
	)
	vi.stubGlobal('fetch', fetchMock)
})

describe('the gateway asks the rules for a write', () => {
	it('holds a finance write that no rule allows, with the exact call, and never reaches the provider', async () => {
		const out = await callTool(appFor({}), 'stripe_api_write', { path: '/v1/refunds' })
		expect(out.result.isError).toBe(true)
		expect(out.result.content[0].text).toContain(HOLD_MESSAGE)
		expect(reachedUpstream()).toBe(false)
		expect(holdOutsideFlow).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				workspaceId: 'ws-1',
				agentId: 'agent-1',
				sessionId: SESSION,
				tool: 'stripe__stripe_api_write',
				args: { path: '/v1/refunds' },
			}),
		)
	})

	it('judges a call from an agent key with no session, a harness outside Maskin, like any other', async () => {
		const out = await callTool(appFor({}, null, 'agent'), 'stripe_api_write', {
			path: '/v1/refunds',
		})
		expect(out.result.isError).toBe(true)
		expect(out.result.content[0].text).toContain(HOLD_MESSAGE)
		expect(reachedUpstream()).toBe(false)
		expect(holdOutsideFlow).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ agentId: 'agent-1', outside: true }),
		)
	})

	it('does not hold a person\u2019s own call with no session', async () => {
		const out = await callTool(appFor({}, null, 'human'), 'stripe_api_write', {
			path: '/v1/refunds',
		})
		expect(out.result.isError).toBeUndefined()
		expect(holdOutsideFlow).not.toHaveBeenCalled()
		expect(reachedUpstream()).toBe(true)
	})

	it('lets the same write through once a person has approved that call', async () => {
		holdOutsideFlow.mockResolvedValue({ held: false })
		const out = await callTool(appFor({}), 'stripe_api_write')
		expect(out.result.isError).toBeUndefined()
		expect(reachedUpstream()).toBe(true)
	})

	it('keeps a finance write on its floor even when a row says Do and tell: a row only tightens', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('stripe'), tier: 'do_and_tell' })])
		const out = await callTool(appFor({}), 'stripe_api_write')
		expect(out.result.isError).toBe(true)
		expect(holdOutsideFlow).toHaveBeenCalledOnce()
		expect(reachedUpstream()).toBe(false)
	})

	it('holds a write that a row asks about on a provider with no floor, and runs it once approved', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('linear'), tier: 'ask' })])
		const linear = { provider: 'linear', label: 'Linear' }
		const held = await callTool(appFor(linear), 'create_issue', { title: 'Fix login' })
		expect(held.result.isError).toBe(true)
		expect(reachedUpstream()).toBe(false)
		holdOutsideFlow.mockResolvedValue({ held: false })
		const approved = await callTool(appFor(linear), 'create_issue', { title: 'Fix login' })
		expect(approved.result.isError).toBeUndefined()
		expect(reachedUpstream()).toBe(true)
	})

	it('lets a write that is not a finance write through with no rules, as today', async () => {
		const out = await callTool(appFor({ provider: 'linear', label: 'Linear' }), 'create_issue')
		expect(out.result.isError).toBeUndefined()
		expect(reachedUpstream()).toBe(true)
		expect(holdOutsideFlow).not.toHaveBeenCalled()
	})

	it('does not look at the rules for a read', async () => {
		const out = await callTool(appFor({}), 'stripe_api_read')
		expect(out.result.isError).toBeUndefined()
		expect(loadMandateRows).not.toHaveBeenCalled()
	})

	it('does not hold a person chatting, who has no session to link a card task to', async () => {
		const out = await callTool(appFor({}, null, 'human'), 'stripe_api_write')
		expect(out.result.isError).toBeUndefined()
		expect(loadMandateRows).not.toHaveBeenCalled()
		expect(holdOutsideFlow).not.toHaveBeenCalled()
	})

	it('holds the call when the rules cannot be read, and sends nothing upstream', async () => {
		loadMandateRows.mockRejectedValue(new Error('db down'))
		const out = await callTool(appFor({}), 'stripe_api_write')
		expect(out.result.isError).toBe(true)
		expect(out.result.content[0].text).toContain('rules for it could not be read')
		expect(reachedUpstream()).toBe(false)
	})

	it('leaves a refused access level to the access refusal, with no rule lookup', async () => {
		const out = await callTool(appFor({ levels: flatLevels('read', 'stripe') }), 'stripe_api_write')
		expect(out.result.isError).toBe(true)
		expect(out.result.content[0].text).toContain('needs Full access to Stripe')
		expect(loadMandateRows).not.toHaveBeenCalled()
	})

	it('asks the rules before the pilot hold, and skips the pilot hold when a rule holds', async () => {
		await callTool(appFor({}), 'stripe_api_write')
		expect(checkPilotHold).not.toHaveBeenCalled()
	})
})

describe('calendar writes pass the rules like any other write', () => {
	const calendar = { provider: 'google-calendar', label: 'Google Calendar' }
	const event = { summary: 'Coffee', attendees: [{ email: 'camilla@example.com' }] }

	it('holds a calendar write that a row asks about, naming the exact call, and never reaches Google', async () => {
		loadMandateRows.mockResolvedValue([
			row({ kind: toolRowKind('google-calendar'), tier: 'ask', source: 'starting' }),
		])
		const out = await callTool(appFor(calendar), 'create_event', event)
		expect(out.result.isError).toBe(true)
		expect(out.result.content[0].text).toContain(HOLD_MESSAGE)
		expect(reachedUpstream()).toBe(false)
		expect(holdOutsideFlow).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				tool: 'google-calendar__create_event',
				args: event,
				sessionId: SESSION,
			}),
		)
	})

	it('holds an update and a delete the same way', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('google-calendar'), tier: 'ask' })])
		for (const name of ['update_event', 'delete_event']) {
			const out = await callTool(appFor(calendar), name, { event_id: 'evt-1' })
			expect(out.result.isError).toBe(true)
		}
		expect(reachedUpstream()).toBe(false)
	})

	it('runs the write once a person has approved that call', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('google-calendar'), tier: 'ask' })])
		holdOutsideFlow.mockResolvedValue({ held: false })
		const out = await callTool(appFor(calendar), 'create_event', event)
		expect(out.result.isError).toBeUndefined()
		expect(reachedUpstream()).toBe(true)
	})

	it('changes nothing for a workspace with no rows: the write goes through, as today', async () => {
		const out = await callTool(appFor(calendar), 'create_event', event)
		expect(out.result.isError).toBeUndefined()
		expect(reachedUpstream()).toBe(true)
		expect(holdOutsideFlow).not.toHaveBeenCalled()
	})

	it('does not hold a calendar read even with an Ask row', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('google-calendar'), tier: 'ask' })])
		const out = await callTool(appFor(calendar), 'list_events')
		expect(out.result.isError).toBeUndefined()
		expect(loadMandateRows).not.toHaveBeenCalled()
	})
})

describe('the proxy for an added public server asks the rules for a write', () => {
	const custom = {
		provider: CUSTOM_MCP_PROVIDER,
		label: 'Docs server',
		allowedTools: ['list_docs', 'delete_doc'],
	}

	it('holds a write with a rule that asks, naming the exact call', async () => {
		loadMandateRows.mockResolvedValue([
			row({ kind: toolRowKind(CUSTOM_MCP_PROVIDER), tier: 'ask' }),
		])
		const out = await callTool(appFor(custom), 'delete_doc', { id: 'doc-1' })
		expect(out.result.isError).toBe(true)
		expect(out.result.content[0].text).toContain(HOLD_MESSAGE)
		expect(reachedUpstream()).toBe(false)
		expect(holdOutsideFlow).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				tool: `${CUSTOM_MCP_PROVIDER}__delete_doc`,
				args: { id: 'doc-1' },
				sessionId: SESSION,
			}),
		)
	})

	it('changes nothing for a server with no rule: the write goes through', async () => {
		const out = await callTool(appFor(custom), 'delete_doc', { id: 'doc-1' })
		expect(out.result.isError).toBeUndefined()
		expect(reachedUpstream()).toBe(true)
		expect(holdOutsideFlow).not.toHaveBeenCalled()
	})

	it("refuses a tool outside the server's list before any rule is read", async () => {
		const out = await callTool(appFor(custom), 'drop_database')
		expect(out.result.isError).toBe(true)
		expect(loadMandateRows).not.toHaveBeenCalled()
	})
})

describe('sends still pass only the send gate', () => {
	const resend = { provider: 'resend', label: 'Resend' }

	it('a Resend send tool is not judged by the rules, so a row for Resend never applies on top of it', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('resend'), tier: 'ask' })])
		const out = await callTool(appFor(resend), 'send-email', { to: 'a@example.com' })
		expect(out.result.isError).toBeUndefined()
		expect(decideSend).toHaveBeenCalledOnce()
		expect(loadMandateRows).not.toHaveBeenCalled()
		expect(holdOutsideFlow).not.toHaveBeenCalled()
	})

	it('a Resend send that the send setting holds is refused by the send gate alone', async () => {
		decideSend.mockResolvedValue('needs_approval')
		const out = await callTool(appFor(resend), 'send-email')
		expect(out.result.isError).toBe(true)
		expect(out.result.content[0].text).toContain('resend_send_email')
		expect(loadMandateRows).not.toHaveBeenCalled()
		expect(reachedUpstream()).toBe(false)
	})

	it('a Gmail send tool is refused for everyone and never reaches the rules', async () => {
		const out = await callTool(appFor({ provider: 'gmail', label: 'Gmail' }), 'send_message')
		expect(out.result.isError).toBe(true)
		expect(out.result.content[0].text).toContain('gmail_send_email')
		expect(loadMandateRows).not.toHaveBeenCalled()
	})
})
