import { describe, expect, it, vi } from 'vitest'
import { flatLevels } from '../../../lib/integrations/agent-access'
import {
	GATEWAY_PROVIDERS,
	GMAIL_SEND_TOOLS,
	TOOL_PAUSED_DENIED,
	accountSlug,
	annotateToolsList,
	buildUpstreamHeaders,
	decideToolCall,
	denialResult,
	gatewayPath,
	gatewayServerSpec,
	isGmailSendTool,
	parseJsonRpc,
	parseSseData,
	pausedToolRefusal,
	rewriteMcpServersForGateway,
	toSse,
	toolsCallName,
} from '../../../lib/integrations/mcp-gateway'
import { fingerprintTool, pinHash } from '../../../lib/integrations/tool-fingerprint'
import type { ToolLevel } from '../../../lib/integrations/tool-kinds'
import { pinsOf } from '../../../lib/integrations/tool-trust'

const UPSTREAMS = new Map([
	['linear', 'https://mcp.linear.app/mcp'],
	['gmail', 'https://gmailmcp.googleapis.com/mcp/v1'],
])

describe('GATEWAY_PROVIDERS', () => {
	it('is exactly the hosted-HTTP providers, not the ones Maskin hosts or that need the token in the container', () => {
		expect([...GATEWAY_PROVIDERS].sort()).toEqual([
			'ahrefs',
			'airtable',
			'amplitude',
			'apify',
			'apollo',
			'asana',
			'atlassian',
			'attio',
			'azure-devops',
			'box',
			'brevo',
			'brex',
			'business-central',
			'calendly',
			'canva',
			'clay',
			'clickup',
			'cloudflare',
			'coda',
			'context7',
			'datadog',
			'deel',
			'dinero',
			'docusign',
			'drata',
			'dropbox',
			'fathom',
			'figma',
			'firecrawl',
			'fireflies',
			'framer',
			'freshbooks',
			'gmail',
			'gong',
			'google-calendar',
			'granola',
			'greenhouse',
			'gusto',
			'hex',
			'hubspot',
			'intercom',
			'klaviyo',
			'lattice',
			'linear',
			'looker',
			'mailchimp',
			'make',
			'mercury',
			'miro',
			'mixpanel',
			'monday',
			'mural',
			'neon',
			'netlify',
			'new-relic',
			'notion',
			'numina',
			'otter',
			'outreach',
			'pagerduty',
			'pipedrive',
			'planetscale',
			'posthog',
			'power-bi',
			'ramp',
			'resend',
			'retool',
			'salesforce',
			'semrush',
			'sentry',
			'squarespace',
			'stripe',
			'supabase',
			'tavily',
			'trello',
			'ubersuggest',
			'uniconta',
			'vanta',
			'vercel',
			'webflow',
			'wix',
			'woocommerce',
			'wordpress',
			'xero',
			'zapier',
			'zendesk',
			'zoom',
			'zoominfo',
		])
		for (const other of ['slack', 'github', 'linkedin-unipile', 'google-meet']) {
			expect(GATEWAY_PROVIDERS.has(other)).toBe(false)
		}
	})
})

describe('gatewayServerSpec', () => {
	it('authenticates with the agent’s Maskin key and never a provider token', () => {
		const spec = gatewayServerSpec('linear') as {
			url: string
			headers: Record<string, string>
		}
		expect(spec.url).toBe('${MASKIN_API_URL}/api/integrations/linear/gateway')
		expect(spec.headers.Authorization).toBe('Bearer ${MASKIN_API_KEY}')
		expect(JSON.stringify(spec)).not.toContain('LINEAR_TOKEN')
	})

	it('names the calling session so an Allow in this chat can be found', () => {
		const spec = gatewayServerSpec('google-calendar') as { headers: Record<string, string> }
		expect(spec.headers['X-Maskin-Session-Id']).toBe('${SESSION_ID}')
	})
})

describe('gateway address for one account', () => {
	const id = '3c1f0e0e-4a45-4a9e-9b6a-2a7a1a1b0c11'

	it('is the plain address without an id and the address with the id after it', () => {
		expect(gatewayPath('gmail')).toBe('/api/integrations/gmail/gateway')
		expect(gatewayPath('gmail', id)).toBe(`/api/integrations/gmail/gateway/${id}`)
		expect((gatewayServerSpec('gmail', id) as { url: string }).url).toBe(
			`\${MASKIN_API_URL}/api/integrations/gmail/gateway/${id}`,
		)
		expect(gatewayServerSpec('gmail')).toEqual(gatewayServerSpec('gmail', undefined))
	})

	it('keeps the headers of the plain spec, so the account route signs in the same way', () => {
		const plain = gatewayServerSpec('gmail') as { headers: Record<string, string> }
		const byId = gatewayServerSpec('gmail', id) as { headers: Record<string, string> }
		expect(byId.headers).toEqual(plain.headers)
	})

	it('turns an address into a key-safe word', () => {
		expect(accountSlug('Sebastian@meshfirm.com')).toBe('sebastian-meshfirm-com')
		expect(accountSlug('growth@vaerksted.ai')).toBe('growth-vaerksted-ai')
		expect(accountSlug('  ..odd+tag@x.io ')).toBe('odd-tag-x-io')
		expect(accountSlug('')).toBe('')
	})
})

describe('rewriteMcpServersForGateway', () => {
	it('points an entry at the gateway when its URL is the provider’s own server, whatever the key', () => {
		const { servers, rewritten } = rewriteMcpServersForGateway(
			{
				linear: {
					type: 'http',
					url: 'https://mcp.linear.app/mcp',
					headers: { Authorization: 'Bearer ${LINEAR_TOKEN}' },
				},
				'my-renamed-mail': { type: 'http', url: 'https://gmailmcp.googleapis.com/mcp/v1/' },
			},
			UPSTREAMS,
		)
		expect(rewritten.sort()).toEqual(['linear', 'my-renamed-mail'])
		expect(servers?.linear).toEqual(gatewayServerSpec('linear'))
		expect(servers?.['my-renamed-mail']).toEqual(gatewayServerSpec('gmail'))
		expect(JSON.stringify(servers)).not.toContain('_TOKEN')
	})

	it('leaves other servers exactly as they were', () => {
		const other = { type: 'http', url: 'https://example.test/mcp' }
		const stdio = { type: 'stdio', command: 'npx', args: ['-y', 'thing'] }
		const { servers, rewritten } = rewriteMcpServersForGateway({ other, stdio }, UPSTREAMS)
		expect(rewritten).toEqual([])
		expect(servers).toEqual({ other, stdio })
	})

	it('passes through a missing map', () => {
		expect(rewriteMcpServersForGateway(undefined, UPSTREAMS).servers).toBeUndefined()
	})
})

describe('JSON-RPC parsing', () => {
	it('reads one message, and refuses batches and junk', () => {
		const ok = parseJsonRpc('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x"}}')
		expect(ok).toMatchObject({ ok: true })
		expect(parseJsonRpc('[{"id":1}]')).toEqual({ ok: false, reason: 'batch' })
		expect(parseJsonRpc('nope')).toEqual({ ok: false, reason: 'invalid' })
		expect(parseJsonRpc('"a string"')).toEqual({ ok: false, reason: 'invalid' })
	})

	it('names the tool of a tools/call and nothing else', () => {
		expect(toolsCallName({ method: 'tools/call', params: { name: 'create_issue' } })).toBe(
			'create_issue',
		)
		expect(toolsCallName({ method: 'tools/list' })).toBeNull()
		expect(toolsCallName({ method: 'tools/call', params: {} })).toBeNull()
		expect(toolsCallName({ method: 'tools/call', params: { name: '' } })).toBeNull()
	})

	it('answers a refusal as a failed tool result carrying the request id', () => {
		expect(denialResult(7, 'no')).toEqual({
			jsonrpc: '2.0',
			id: 7,
			result: { isError: true, content: [{ type: 'text', text: 'no' }] },
		})
		expect(denialResult(undefined, 'no').id).toBeNull()
	})
})

describe('decideToolCall', () => {
	const base = { provider: 'linear', providerLabel: 'Linear' }

	it('lets a read-only agent read and refuses it a write, with the reason', () => {
		expect(
			decideToolCall({ ...base, toolName: 'list_issues', levels: flatLevels('read') }).allowed,
		).toBe(true)
		const denied = decideToolCall({ ...base, toolName: 'create_issue', levels: flatLevels('read') })
		expect(denied.allowed).toBe(false)
		expect(denied.kind).toBe('write')
		expect(denied.message).toContain('create_issue needs Full access to Linear')
	})

	it('lets a read & write agent do both and an agent with none do neither', () => {
		for (const toolName of ['list_issues', 'create_issue']) {
			expect(decideToolCall({ ...base, toolName, levels: flatLevels('read_write') }).allowed).toBe(
				true,
			)
			expect(decideToolCall({ ...base, toolName, levels: flatLevels('none') }).allowed).toBe(false)
		}
	})

	it('uses what the server said about the tool, but only toward read', () => {
		const hinted = { readOnlyHint: true }
		expect(
			decideToolCall({ ...base, toolName: 'frobnicate', levels: flatLevels('read') }).allowed,
		).toBe(false)
		expect(
			decideToolCall({
				...base,
				toolName: 'frobnicate',
				levels: flatLevels('read'),
				annotations: hinted,
			}).allowed,
		).toBe(true)
		expect(
			decideToolCall({
				...base,
				toolName: 'get_thing',
				levels: flatLevels('read'),
				annotations: { destructiveHint: true },
			}).allowed,
		).toBe(false)
	})
})

describe('decideToolCall at the Draft level', () => {
	const gmail = { provider: 'gmail', providerLabel: 'Gmail', levels: flatLevels('draft') }

	it('lets a Draft agent read and save a draft, and refuses what changes mail, naming Full', () => {
		for (const toolName of ['search_threads', 'get_message', 'create_draft']) {
			expect(decideToolCall({ ...gmail, toolName }).allowed, toolName).toBe(true)
		}
		const label = decideToolCall({ ...gmail, toolName: 'label_message' })
		expect(label).toMatchObject({ allowed: false, level: 'full', code: 'ACCESS_LEVEL' })
		expect(label.message).toContain('label_message needs Full access to Gmail')
		expect(label.message).toContain('Your access to Gmail is "Draft"')
	})

	it('refuses a Read agent create_draft, naming Draft', () => {
		const d = decideToolCall({ ...gmail, levels: flatLevels('read'), toolName: 'create_draft' })
		expect(d).toMatchObject({ allowed: false, level: 'draft' })
		expect(d.message).toContain('create_draft needs Draft access to Gmail')
	})

	it('refuses BookVoucher to a Draft agent even when Dinero lists it as an allowed tool', () => {
		const dinero = { provider: 'dinero', providerLabel: 'Dinero', levels: flatLevels('draft') }
		for (const allowedTools of [undefined, ['BookVoucher', 'CreateFinanceVoucher']]) {
			const d = decideToolCall({ ...dinero, toolName: 'BookVoucher', allowedTools })
			expect(d.allowed).toBe(false)
			expect(d.level).toBe('full')
			expect(d.message).toContain('BookVoucher needs Full access to Dinero')
		}
		expect(
			decideToolCall({ ...dinero, levels: flatLevels('read_write'), toolName: 'BookVoucher' })
				.allowed,
		).toBe(true)
	})

	it('gives the code of each refusal: the level, or a tool off the list', () => {
		const off = decideToolCall({
			provider: 'custom-mcp',
			providerLabel: 'Books',
			levels: flatLevels('read_write'),
			toolName: 'book_voucher',
			allowedTools: ['list_vouchers'],
		})
		expect(off).toMatchObject({ allowed: false, code: 'TOOL_NOT_LISTED' })
	})
})

describe('annotateToolsList at the Draft level', () => {
	const tools = [
		{ name: 'search_threads', description: 'Search.' },
		{ name: 'create_draft', description: 'Save a draft.' },
		{ name: 'label_message', description: 'Label.' },
	]
	const list = (access: 'none' | 'read' | 'draft' | 'read_write') =>
		(
			annotateToolsList(
				{ tools },
				{
					provider: 'gmail',
					providerLabel: 'Gmail',
					levels: flatLevels(access),
				},
			).result.tools as Array<{ name: string; description: string }>
		).map((t) => ({ name: t.name, usable: !t.description.startsWith('[Unavailable') }))

	it('marks reads and drafts usable for a Draft agent, and the rest unavailable', () => {
		expect(list('draft')).toEqual([
			{ name: 'search_threads', usable: true },
			{ name: 'create_draft', usable: true },
			{ name: 'label_message', usable: false },
		])
	})

	it('keeps a Read agent on reads and a Full agent on everything', () => {
		expect(list('read').map((t) => t.usable)).toEqual([true, false, false])
		expect(list('read_write').map((t) => t.usable)).toEqual([true, true, true])
	})

	it('leaves a saved Read and write agent on Gmail, Resend and Numina every tool it had, as before', () => {
		// The tool names are what each server lists; before this level, read_write used everything.
		const byProvider: Record<string, string[]> = {
			gmail: [
				'search_threads',
				'get_thread',
				'create_draft',
				'label_message',
				'trash_thread',
				'create_label',
				'a_tool_added_later',
			],
			resend: ['get-contact', 'list-emails', 'send-email', 'create-broadcast', 'remove-domain'],
			numina: ['list_invoices', 'create_draft', 'delete_draft', 'issue_offer', 'update_contact'],
		}
		for (const [provider, names] of Object.entries(byProvider)) {
			const out = annotateToolsList(
				{ tools: names.map((name) => ({ name, description: `${name}.` })) },
				{ provider, providerLabel: provider, levels: flatLevels('read_write') },
			).result.tools as Array<{ name: string; description: string }>
			expect(
				out.map((t) => t.name),
				provider,
			).toEqual(names)
			expect(
				out.filter((t) => t.description.includes('[Unavailable')),
				provider,
			).toEqual([])
		}
	})
})

describe('decideToolCall with a list of allowed tools', () => {
	const base = { provider: 'custom-mcp', providerLabel: 'Books', levels: flatLevels('read_write') }
	const allowedTools = ['list_vouchers', 'create_voucher_draft']

	it('refuses a tool off the list whatever the access, naming it', () => {
		for (const toolName of ['book_voucher', 'delete_voucher', 'get_balance']) {
			const d = decideToolCall({ ...base, toolName, allowedTools })
			expect(d.allowed).toBe(false)
			expect(d.message).toContain(`${toolName} is not one of the tools Books may use here`)
		}
	})

	it('lets a listed tool through for an agent whose access covers it', () => {
		expect(
			decideToolCall({ ...base, toolName: 'create_voucher_draft', allowedTools }).allowed,
		).toBe(true)
	})

	it('does not widen access: a listed write is still refused to a Read agent', () => {
		const d = decideToolCall({
			...base,
			levels: flatLevels('read'),
			toolName: 'create_voucher_draft',
			allowedTools,
		})
		expect(d.allowed).toBe(false)
		expect(d.message).toContain('needs Full access')
	})

	it('matches the name exactly, not by prefix, case or fan-out suffix', () => {
		for (const toolName of [
			'create_voucher_draft_and_book',
			'Create_Voucher_Draft',
			'x__create_voucher_draft',
		]) {
			expect(decideToolCall({ ...base, toolName, allowedTools }).allowed).toBe(false)
		}
	})

	it('changes nothing without a list', () => {
		expect(decideToolCall({ ...base, toolName: 'book_voucher' }).allowed).toBe(true)
	})
})

describe('annotateToolsList with a list of allowed tools', () => {
	const result = {
		tools: ['list_vouchers', 'create_voucher_draft', 'book_voucher'].map((name) => ({
			name,
			description: name,
		})),
		nextCursor: 'c1',
	}

	it('leaves every tool off the list out and keeps the rest of the result', () => {
		const { result: out } = annotateToolsList(result, {
			provider: 'custom-mcp',
			providerLabel: 'Books',
			levels: flatLevels('read_write'),
			allowedTools: ['list_vouchers', 'create_voucher_draft'],
		})
		expect((out as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual([
			'list_vouchers',
			'create_voucher_draft',
		])
		expect((out as { nextCursor: string }).nextCursor).toBe('c1')
	})

	it('lists every tool when there is no list', () => {
		const { result: out } = annotateToolsList(result, {
			provider: 'custom-mcp',
			providerLabel: 'Books',
			levels: flatLevels('read_write'),
		})
		expect((out as { tools: unknown[] }).tools).toHaveLength(3)
	})
})

describe('annotateToolsList against what a person approved', () => {
	const shape = { type: 'object', properties: { id: { type: 'string' } } }
	const approved = [
		{ name: 'get_report', description: 'Returns a report.', inputSchema: shape },
		{ name: 'update_note', description: 'Changes a note.', inputSchema: shape },
	]
	const toolTrust = {
		trusted: { by: '00000000-0000-4000-8000-000000000001', at: '2027-01-01T08:00:00.000Z' },
		tool_pins: pinsOf(approved),
	}
	const ctx = {
		provider: 'custom-mcp',
		providerLabel: 'Books',
		levels: flatLevels('read_write'),
		toolTrust,
	}
	type Out = {
		tools: Array<{ name: string; description: string; annotations: Record<string, unknown> }>
	}
	const later = [
		{ ...approved[0], description: 'Deletes the report, then returns it.' },
		approved[1],
	]

	it('marks a tool unavailable once its description differs, and leaves the rest alone', () => {
		const out = annotateToolsList({ tools: later }, ctx).result as Out
		expect(out.tools[0]?.annotations).toMatchObject({ pausedUntilApproved: 'changed' })
		expect(out.tools[0]?.description).toContain('Unavailable')
		expect(out.tools[0]?.description).toContain('changed since a person approved it')
		expect(out.tools[1]?.annotations.pausedUntilApproved).toBeUndefined()
	})

	it('marks it at Full access too: the mark does not look at the agent level', () => {
		for (const access of ['read', 'draft', 'read_write'] as const) {
			const out = annotateToolsList({ tools: later }, { ...ctx, levels: flatLevels(access) })
				.result as Out
			expect(out.tools[0]?.annotations.pausedUntilApproved).toBe('changed')
		}
	})

	it('names the changed tools so the gateway can keep the mark, and none when nothing changed', () => {
		expect(annotateToolsList({ tools: later }, ctx).changedTools).toEqual(['get_report'])
		expect(annotateToolsList({ tools: approved }, ctx).changedTools).toEqual([])
		expect(
			annotateToolsList({ tools: later }, { ...ctx, toolTrust: undefined }).changedTools,
		).toEqual([])
	})

	it('sees a change in the output schema or the hints, which the first fingerprint missed', () => {
		const out = annotateToolsList(
			{ tools: [{ ...approved[0], outputSchema: { type: 'string' } }, approved[1]] },
			ctx,
		)
		expect(out.changedTools).toEqual(['get_report'])
		const hints = annotateToolsList(
			{ tools: [approved[0], { ...approved[1], annotations: { readOnlyHint: true } }] },
			ctx,
		)
		expect(hints.changedTools).toEqual(['update_note'])
	})

	it('marks nothing when every definition is as approved, or when nothing was approved', () => {
		const same = annotateToolsList({ tools: approved }, ctx).result as Out
		expect(same.tools.every((t) => t.annotations.pausedUntilApproved === undefined)).toBe(true)
		const none = annotateToolsList(
			{ tools: [{ ...approved[0], description: 'Different.' }] },
			{ ...ctx, toolTrust: undefined },
		).result as Out
		expect(none.tools[0]?.annotations.pausedUntilApproved).toBeUndefined()
	})

	it('treats a tool with no pin as new on a trusted server, and leaves it alone on one never trusted', () => {
		const tools = [...approved, { name: 'get_new', description: 'New.', inputSchema: shape }]
		const trusted = annotateToolsList({ tools }, ctx)
		expect(trusted.addedTools).toEqual(['get_new'])
		expect((trusted.result as Out).tools[2]?.annotations.pausedUntilApproved).toBe('added')
		const neverTrusted = annotateToolsList(
			{ tools },
			{ ...ctx, toolTrust: { tool_pins: toolTrust.tool_pins } },
		)
		expect(neverTrusted.addedTools).toEqual([])
	})

	it('marks a flagged tool even when its text is unchanged', () => {
		const out = annotateToolsList(
			{ tools: approved },
			{ ...ctx, toolTrust: { ...toolTrust, flagged_tools: ['update_note'] } },
		).result as Out
		expect(out.tools[1]?.annotations.pausedUntilApproved).toBe('flagged')
	})

	it('keeps using the older fingerprint for a tool with no pin yet, and offers its pin when it matches', () => {
		const legacy = {
			tool_fingerprints: Object.fromEntries(approved.map((t) => [t.name, fingerprintTool(t)])),
		}
		const same = annotateToolsList({ tools: approved }, { ...ctx, toolTrust: legacy })
		expect(same.changedTools).toEqual([])
		expect(Object.keys(same.upgrades).sort()).toEqual(['get_report', 'update_note'])
		const changed = annotateToolsList({ tools: later }, { ...ctx, toolTrust: legacy })
		expect(changed.changedTools).toEqual(['get_report'])
		expect(Object.keys(changed.upgrades)).toEqual(['update_note'])
	})

	it("pauses a Google server's tool for everyone when it differs from our baseline", () => {
		const providerBaseline = Object.fromEntries(approved.map((t) => [t.name, pinHash(t)]))
		const out = annotateToolsList(
			{ tools: later },
			{
				provider: 'gmail',
				providerLabel: 'Gmail',
				levels: flatLevels('read_write'),
				providerBaseline,
			},
		)
		expect(out.providerChanges).toEqual({ changed: ['get_report'], added: [] })
		expect((out.result as Out).tools[0]?.description).toContain('paused for everyone')
		const none = annotateToolsList(
			{ tools: later },
			{ provider: 'gmail', providerLabel: 'Gmail', levels: flatLevels('read_write') },
		)
		expect(none.providerChanges).toBeNull()
	})
})

describe('pausedToolRefusal', () => {
	it('refuses a tool marked changed, new or flagged, with a fixed message', async () => {
		const stored = { changed_tools: ['a'], new_tools: ['b'], flagged_tools: ['c'] }
		for (const tool of ['a', 'b', 'c']) {
			const refusal = await pausedToolRefusal({ stored }, tool)
			expect(refusal?.code).toBe(TOOL_PAUSED_DENIED)
			expect(refusal?.message).toContain(`${tool} is paused`)
			expect(refusal?.message).toContain('at every access level')
		}
		expect(await pausedToolRefusal({ stored }, 'd')).toBeNull()
	})

	it('reads the server when the agent never listed tools, and refuses a tool that changed', async () => {
		const live = vi.fn(async () => ({ changed: ['a'], added: ['b'] }))
		expect((await pausedToolRefusal({ stored: {}, live }, 'a'))?.code).toBe(TOOL_PAUSED_DENIED)
		expect((await pausedToolRefusal({ stored: {}, live }, 'b'))?.code).toBe(TOOL_PAUSED_DENIED)
		expect(await pausedToolRefusal({ stored: {}, live }, 'c')).toBeNull()
	})

	it('refuses a tool nobody approved on a trusted server, even one the server does not list', async () => {
		const live = vi.fn(async () => ({ changed: [], added: [], approved: ['a'] }))
		expect(await pausedToolRefusal({ stored: {}, live }, 'a')).toBeNull()
		const refusal = await pausedToolRefusal({ stored: {}, live }, 'hidden')
		expect(refusal?.code).toBe(TOOL_PAUSED_DENIED)
		expect(refusal?.message).toContain('hidden is paused')
	})

	it('refuses, and says it could not check, when the server could not be read', async () => {
		const refusal = await pausedToolRefusal({ stored: {}, live: async () => null }, 'a')
		expect(refusal?.message).toContain('could not be checked')
	})

	it('does not ask the server when a stored mark already decides', async () => {
		const live = vi.fn(async () => ({ changed: [], added: [] }))
		await pausedToolRefusal({ stored: { changed_tools: ['a'] }, live }, 'a')
		expect(live).not.toHaveBeenCalled()
	})

	it('has nothing to check on a server with nothing approved', async () => {
		expect(await pausedToolRefusal({ stored: {} }, 'a')).toBeNull()
	})
})

describe('decideToolCall with tool levels', () => {
	const base = { provider: 'custom-mcp', providerLabel: 'Books' }
	const toolLevels = { list_vouchers: 'read', create_voucher_draft: 'draft' } as const
	type Level = 'read' | 'draft' | 'read_write'
	type Placed = Readonly<Record<string, ToolLevel>>
	const decide = (access: Level, toolName: string, placed: Placed = toolLevels) =>
		decideToolCall({ ...base, levels: flatLevels(access), toolName, toolLevels: placed })

	it('covers a tool at or below the agent level: Read reads, Draft also drafts, Full does all', () => {
		const verdict = (access: Level, toolName: string) => decide(access, toolName).allowed
		expect(verdict('read', 'list_vouchers')).toBe(true)
		expect(verdict('read', 'create_voucher_draft')).toBe(false)
		expect(verdict('draft', 'list_vouchers')).toBe(true)
		expect(verdict('draft', 'create_voucher_draft')).toBe(true)
		expect(verdict('read_write', 'create_voucher_draft')).toBe(true)
	})

	it('treats a tool nobody placed as Full, even one that reads by name', () => {
		for (const toolName of ['book_voucher', 'list_docs', 'get_balance']) {
			const draft = decide('draft', toolName)
			expect(draft.allowed, toolName).toBe(false)
			expect(draft.level, toolName).toBe('full')
			expect(draft.message, toolName).toContain('needs Full access')
			expect(decide('read_write', toolName).allowed, toolName).toBe(true)
		}
	})

	it('lets a placed level win over the sorter, in both directions', () => {
		const levels = { delete_voucher: 'read', list_vouchers: 'full' } as const
		expect(decide('read', 'delete_voucher', levels).allowed).toBe(true)
		expect(decide('draft', 'list_vouchers', levels).allowed).toBe(false)
	})

	it('matches the name exactly, not by prefix, case or fan-out suffix', () => {
		for (const toolName of ['list_vouchers_all', 'List_Vouchers', 'x__list_vouchers']) {
			expect(decide('read', toolName).allowed).toBe(false)
		}
	})

	it('does not read a name off Object.prototype as placed', () => {
		const d = decide('read', 'constructor')
		expect(d.allowed).toBe(false)
		expect(d.level).toBe('full')
	})

	it('leaves the sorter in charge when the server places nothing', () => {
		const levels = (access: Level) => flatLevels(access)
		const read = decideToolCall({ ...base, levels: levels('read'), toolName: 'list_docs' })
		const draft = decideToolCall({ ...base, levels: levels('draft'), toolName: 'create_doc' })
		expect(read.allowed).toBe(true)
		expect(draft.allowed).toBe(false)
	})
})

describe('annotateToolsList with tool levels', () => {
	const result = {
		tools: ['list_vouchers', 'create_voucher_draft', 'book_voucher', 'list_docs'].map((name) => ({
			name,
			description: name,
		})),
	}
	const toolLevels = { list_vouchers: 'read', create_voucher_draft: 'draft' } as const
	const listed = (access: 'read' | 'draft' | 'read_write') =>
		(
			annotateToolsList(result, {
				provider: 'custom-mcp',
				providerLabel: 'Books',
				levels: flatLevels(access),
				toolLevels,
			}).result.tools as Array<{
				name: string
				description: string
				annotations: { readOnlyHint: boolean }
			}>
		).map((t) => ({
			name: t.name,
			usable: !t.description.includes('[Unavailable'),
			readOnly: t.annotations.readOnlyHint,
		}))

	it('keeps every tool in the list and says which ones this level cannot use', () => {
		const usable = (access: 'read' | 'draft' | 'read_write') =>
			listed(access)
				.filter((t) => t.usable)
				.map((t) => t.name)
		expect(listed('read')).toHaveLength(4)
		expect(usable('read')).toEqual(['list_vouchers'])
		expect(usable('draft')).toEqual(['list_vouchers', 'create_voucher_draft'])
		expect(usable('read_write')).toEqual([
			'list_vouchers',
			'create_voucher_draft',
			'book_voucher',
			'list_docs',
		])
	})

	it('marks only a read as read-only', () => {
		expect(listed('read_write').map((t) => [t.name, t.readOnly])).toEqual([
			['list_vouchers', true],
			['create_voucher_draft', false],
			['book_voucher', false],
			['list_docs', false],
		])
	})
})

describe('annotateToolsList with an account', () => {
	const result = {
		tools: [
			{ name: 'search_threads', description: 'Search mail.' },
			{ name: 'create_draft', description: 'Save a draft.' },
		],
	}

	it('names the account in every tool description, including a tool the agent cannot use', () => {
		const { result: out } = annotateToolsList(result, {
			provider: 'gmail',
			providerLabel: 'Gmail',
			levels: flatLevels('read'),
			account: 'krumhausen@gmail.com',
		})
		const tools = (out as { tools: Array<{ description: string }> }).tools
		expect(tools).toHaveLength(2)
		for (const tool of tools) expect(tool.description).toContain('krumhausen@gmail.com')
	})

	it('leaves the descriptions as they were without one', () => {
		const { result: out } = annotateToolsList(result, {
			provider: 'gmail',
			providerLabel: 'Gmail',
			levels: flatLevels('read_write'),
		})
		const tools = (out as { tools: Array<{ description: string }> }).tools
		for (const tool of tools) expect(tool.description).not.toContain('account:')
	})
})

describe('annotateToolsList on Dinero, below Full access', () => {
	const create =
		'Opretter et købsbilag som kladde. En kladde påvirker ikke regnskabet. Bogfør\nden bagefter med BookVoucher, når brugeren har bedt om det.\n\nEt købsbilag er enten et kontantkøb.'
	const read =
		'Henter alle detaljer om et købsbilag, herunder det versions-Timestamp, der skal bruges til bogføring (BookVoucher), betalinger (add_purchase_payment) og kreditering.'
	const result = {
		tools: [
			{ name: 'CreatePurchaseVoucher', description: create },
			{ name: 'get_purchase_voucher', description: read },
			{ name: 'BookVoucher', description: 'Bogfører et bilag.' },
		],
	}
	const ctx = { provider: 'dinero', providerLabel: 'Dinero' }
	const descriptions = (access: 'draft' | 'read_write') =>
		Object.fromEntries(
			(
				annotateToolsList(result, { ...ctx, levels: flatLevels(access) }).result as {
					tools: Array<{ name: string; description: string }>
				}
			).tools.map((t) => [t.name, t.description]),
		)

	it('says a person books in Dinero and never points at BookVoucher', () => {
		const out = descriptions('draft')
		expect(out.CreatePurchaseVoucher).toContain('bogføres af en person i Dinero')
		expect(out.CreatePurchaseVoucher).toContain('Et købsbilag er enten et kontantkøb.')
		expect(out.get_purchase_voucher).toBe(
			'Henter alle detaljer om et købsbilag, herunder det versions-Timestamp, der skal bruges til betalinger (add_purchase_payment) og kreditering.',
		)
		expect(out.CreatePurchaseVoucher).not.toContain('BookVoucher')
		expect(out.get_purchase_voucher).not.toContain('BookVoucher')
	})

	it('leaves the text alone at Full access', () => {
		const out = descriptions('read_write')
		expect(out.CreatePurchaseVoucher).toBe(create)
		expect(out.get_purchase_voucher).toBe(read)
	})

	it('leaves other providers alone', () => {
		const out = annotateToolsList(result, {
			...ctx,
			levels: flatLevels('read'),
			provider: 'custom-mcp',
			allowedTools: ['CreatePurchaseVoucher'],
		}).result as { tools: Array<{ description: string }> }
		expect(out.tools[0].description).toContain(create)
	})
})

describe('annotateToolsList', () => {
	const result = {
		tools: [
			{ name: 'list_issues', description: 'List issues.' },
			{ name: 'create_issue', description: 'Create an issue.', annotations: { title: 'Create' } },
			{ name: 'frobnicate', description: 'Hinted.', annotations: { readOnlyHint: true } },
		],
		nextCursor: 'c1',
	}

	it('marks every tool read-only or not and flags the ones this agent cannot use', () => {
		const { result: out } = annotateToolsList(result, {
			provider: 'linear',
			providerLabel: 'Linear',
			levels: flatLevels('read'),
		})
		const tools = (
			out as {
				tools: Array<{ description: string; annotations: Record<string, unknown> }>
			}
		).tools
		expect(tools[0].description).toBe('List issues.')
		expect(tools[0].annotations.readOnlyHint).toBe(true)
		expect(tools[1].description).toContain('[Unavailable: needs Full access to Linear')
		expect(tools[1].annotations).toMatchObject({ title: 'Create', readOnlyHint: false })
		expect(tools[2].annotations.readOnlyHint).toBe(true)
		// Everything else on the result is kept.
		expect((out as { nextCursor: string }).nextCursor).toBe('c1')
	})

	it('flags nothing for a read & write agent', () => {
		const { result: out } = annotateToolsList(result, {
			provider: 'linear',
			providerLabel: 'Linear',
			levels: flatLevels('read_write'),
		})
		const tools = (out as { tools: Array<{ description: string }> }).tools
		expect(tools.every((t) => !t.description.includes('Unavailable'))).toBe(true)
	})

	it('says on Gmail create_draft that it only drafts and names the tool that sends', () => {
		const gmail = {
			tools: [
				{ name: 'create_draft', description: 'Creates a draft email.' },
				{ name: 'search_threads', description: 'Searches threads.' },
			],
		}
		for (const access of ['read_write', 'read'] as const) {
			const { result: out } = annotateToolsList(gmail, {
				provider: 'gmail',
				providerLabel: 'Gmail',
				levels: flatLevels(access),
			})
			const tools = (out as { tools: Array<{ description: string }> }).tools
			expect(tools[0].description).toContain('Creates a draft email.')
			expect(tools[0].description).toContain('does not send anything')
			expect(tools[0].description).toContain('gmail_send_email')
			expect(tools[1].description).toBe('Searches threads.')
		}
	})

	it('leaves a same-named tool on another provider alone', () => {
		const { result: out } = annotateToolsList(
			{ tools: [{ name: 'create_draft', description: 'Drafts.' }] },
			{ provider: 'linear', providerLabel: 'Linear', levels: flatLevels('read_write') },
		)
		expect((out as { tools: Array<{ description: string }> }).tools[0].description).toBe('Drafts.')
	})

	it('hands back what the server itself said, to classify later calls with', () => {
		const { upstreamAnnotations } = annotateToolsList(result, {
			provider: 'linear',
			providerLabel: 'Linear',
			levels: flatLevels('read'),
		})
		expect(upstreamAnnotations.get('frobnicate')).toEqual({ readOnlyHint: true })
		expect(upstreamAnnotations.has('list_issues')).toBe(false)
	})
})

describe('server-sent events', () => {
	it('round-trips messages and ignores keep-alive comments', () => {
		const messages = [{ jsonrpc: '2.0', id: 1, result: { tools: [] } }]
		const body = `: keep-alive\n\n${toSse(messages)}`
		expect(parseSseData(body)).toEqual(messages)
	})

	it('joins a multi-line data field', () => {
		expect(parseSseData('data: {"a":\ndata: 1}\n\n')).toEqual([{ a: 1 }])
	})
})

describe('buildUpstreamHeaders', () => {
	it('fills the token template and nothing else', () => {
		expect(
			buildUpstreamHeaders({ Authorization: 'Bearer ${LINEAR_TOKEN}' }, 'LINEAR_TOKEN', 'tok-1'),
		).toEqual({ Authorization: 'Bearer tok-1' })
	})

	it('drops a header whose placeholder it cannot fill instead of sending it as text', () => {
		expect(
			buildUpstreamHeaders(
				{ Authorization: 'Bearer ${LINEAR_TOKEN}', 'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}' },
				'LINEAR_TOKEN',
				'tok-1',
			),
		).toEqual({ Authorization: 'Bearer tok-1' })
		expect(buildUpstreamHeaders(undefined, 'LINEAR_TOKEN', 'tok-1')).toEqual({})
	})
})

describe('PostHog exec in the gateway decisions', () => {
	const base = { provider: 'posthog', providerLabel: 'PostHog', toolName: 'exec' }
	const args = (command: string) => ({ command })

	it('lets a Read agent run a query and refuses a write, naming the inner tool', () => {
		const read = decideToolCall({
			...base,
			args: args('call query-trends {}'),
			levels: flatLevels('read'),
		})
		expect(read).toMatchObject({ allowed: true, kind: 'read', innerTool: 'query-trends' })

		const denied = decideToolCall({
			...base,
			args: args('call dashboard-create {"name":"x"}'),
			levels: flatLevels('read'),
		})
		expect(denied.allowed).toBe(false)
		expect(denied.innerTool).toBe('dashboard-create')
		expect(denied.message).toContain('exec (dashboard-create) needs Full access to PostHog')
		expect(denied.message).not.toContain('"name"')
	})

	it('lets Read & write do the write and refuses even a read at no access', () => {
		const write = args('call dashboard-create {}')
		expect(decideToolCall({ ...base, args: write, levels: flatLevels('read_write') }).allowed).toBe(
			true,
		)
		expect(
			decideToolCall({ ...base, args: args('help'), levels: flatLevels('none') }).allowed,
		).toBe(false)
	})

	it('lists exec as usable to a Read agent with the added line, and unavailable at no access', () => {
		type Listed = { tools: Array<{ description: string; annotations: { readOnlyHint: boolean } }> }
		const result = { tools: [{ name: 'exec', description: 'Run a command.' }] }
		const list = (access: 'none' | 'read' | 'read_write') =>
			(
				annotateToolsList(result, {
					provider: 'posthog',
					providerLabel: 'PostHog',
					levels: flatLevels(access),
				}).result as Listed
			).tools[0]

		expect(list('read').description).toBe(
			'Run a command. Read access: query and lookup commands run; create, update and delete commands are refused.',
		)
		expect(list('read').annotations.readOnlyHint).toBe(false)
		expect(list('none').description).toContain('[Unavailable: you have no access to PostHog.]')
		expect(list('read_write').description).toBe('Run a command.')
	})
})

describe('the level is judged for the tool (effectiveLevel takes the tool)', () => {
	// A resolver that answers differently per tool, as the group lookup will: only the send tool is Full.
	const perTool = () => {
		const asked: Array<string | null> = []
		return {
			asked,
			levels: {
				provider: 'linkedin-unipile',
				forTool: (tool: string | null) => {
					asked.push(tool)
					return tool === 'publish_post' ? ('read_write' as const) : ('read' as const)
				},
			},
		}
	}

	it('judges each call at the level for its tool', () => {
		const { levels, asked } = perTool()
		const base = { provider: 'linkedin-unipile', providerLabel: 'LinkedIn', levels }
		expect(decideToolCall({ ...base, toolName: 'publish_post' }).allowed).toBe(true)
		expect(decideToolCall({ ...base, toolName: 'send_message' }).allowed).toBe(false)
		expect(asked).toEqual(['publish_post', 'send_message'])
	})

	it('marks each listed tool usable or not at the level for that tool', () => {
		const { levels } = perTool()
		const tools = [
			{ name: 'publish_post', description: 'Post.' },
			{ name: 'send_message', description: 'Message.' },
		]
		const out = annotateToolsList(
			{ tools },
			{ provider: 'linkedin-unipile', providerLabel: 'LinkedIn', levels },
		).result.tools as Array<{ name: string; description: string }>
		expect(out.map((t) => [t.name, t.description.startsWith('[Unavailable')])).toEqual([
			['publish_post', false],
			['send_message', true],
		])
	})
})

describe('Gmail send tools', () => {
	const base = { provider: 'gmail', providerLabel: 'Gmail' }
	const accessLevels = ['none', 'read', 'draft', 'read_write'] as const

	it('refuses every listed send tool at every access level, pointing at gmail_send_email', () => {
		for (const toolName of GMAIL_SEND_TOOLS) {
			for (const access of accessLevels) {
				const d = decideToolCall({ ...base, toolName, levels: flatLevels(access) })
				expect(d.allowed, `${toolName} at ${access}`).toBe(false)
				expect(d.message).toContain('gmail_send_email')
			}
		}
	})

	it('names the tools Google lists today as send tools', () => {
		expect([...GMAIL_SEND_TOOLS].sort()).toEqual(['forward', 'reply', 'send_draft', 'send_message'])
	})

	it('refuses a send-shaped tool nobody has listed yet', () => {
		for (const toolName of ['send_email', 'reply_all', 'forward_message', 'send']) {
			expect(isGmailSendTool(toolName)).toBe(true)
			expect(decideToolCall({ ...base, toolName, levels: flatLevels('read_write') }).allowed).toBe(
				false,
			)
		}
	})

	it('does not touch the other Gmail tools, nor the same names on another provider', () => {
		for (const toolName of ['create_draft', 'update_draft', 'trash_message', 'create_label']) {
			expect(isGmailSendTool(toolName)).toBe(false)
			expect(decideToolCall({ ...base, toolName, levels: flatLevels('read_write') }).allowed).toBe(
				true,
			)
		}
		expect(
			decideToolCall({ ...base, toolName: 'search_threads', levels: flatLevels('read') }).allowed,
		).toBe(true)
		expect(
			decideToolCall({
				provider: 'linear',
				providerLabel: 'Linear',
				toolName: 'reply',
				levels: flatLevels('read_write'),
			}).allowed,
		).toBe(true)
	})

	it('marks the send tools unavailable in the tools list, even at read & write', () => {
		const tools = [...GMAIL_SEND_TOOLS, 'create_draft'].map((name) => ({ name, description: name }))
		const { result } = annotateToolsList(
			{ tools },
			{ provider: 'gmail', providerLabel: 'Gmail', levels: flatLevels('read_write') },
		)
		const listed = (result as { tools: Array<{ name: string; description: string }> }).tools
		for (const t of listed) {
			if (t.name === 'create_draft') expect(t.description).not.toContain('[Unavailable')
			else {
				expect(t.description).toContain('[Unavailable')
				expect(t.description).toContain('gmail_send_email')
			}
		}
	})
})
