import { describe, expect, it } from 'vitest'
import {
	GATEWAY_PROVIDERS,
	GMAIL_SEND_TOOLS,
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
	rewriteMcpServersForGateway,
	toSse,
	toolsCallName,
} from '../../../lib/integrations/mcp-gateway'

const UPSTREAMS = new Map([
	['linear', 'https://mcp.linear.app/mcp'],
	['gmail', 'https://gmailmcp.googleapis.com/mcp/v1'],
])

describe('GATEWAY_PROVIDERS', () => {
	it('is exactly the hosted-HTTP providers, not the ones Maskin hosts or that need the token in the container', () => {
		expect([...GATEWAY_PROVIDERS].sort()).toEqual([
			'airtable',
			'amplitude',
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
			'datadog',
			'deel',
			'dinero',
			'docusign',
			'drata',
			'dropbox',
			'fathom',
			'figma',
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
			'sentry',
			'squarespace',
			'stripe',
			'supabase',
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
		expect(decideToolCall({ ...base, toolName: 'list_issues', access: 'read' }).allowed).toBe(true)
		const denied = decideToolCall({ ...base, toolName: 'create_issue', access: 'read' })
		expect(denied.allowed).toBe(false)
		expect(denied.kind).toBe('write')
		expect(denied.message).toContain('create_issue needs write access to Linear')
	})

	it('lets a read & write agent do both and an agent with none do neither', () => {
		for (const toolName of ['list_issues', 'create_issue']) {
			expect(decideToolCall({ ...base, toolName, access: 'read_write' }).allowed).toBe(true)
			expect(decideToolCall({ ...base, toolName, access: 'none' }).allowed).toBe(false)
		}
	})

	it('uses what the server said about the tool, but only toward read', () => {
		const hinted = { readOnlyHint: true }
		expect(decideToolCall({ ...base, toolName: 'frobnicate', access: 'read' }).allowed).toBe(false)
		expect(
			decideToolCall({ ...base, toolName: 'frobnicate', access: 'read', annotations: hinted })
				.allowed,
		).toBe(true)
		expect(
			decideToolCall({
				...base,
				toolName: 'get_thing',
				access: 'read',
				annotations: { destructiveHint: true },
			}).allowed,
		).toBe(false)
	})
})

describe('decideToolCall with a list of allowed tools', () => {
	const base = { provider: 'custom-mcp', providerLabel: 'Books', access: 'read_write' as const }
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
			access: 'read',
			toolName: 'create_voucher_draft',
			allowedTools,
		})
		expect(d.allowed).toBe(false)
		expect(d.message).toContain('needs write access')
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
			access: 'read_write',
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
			access: 'read_write',
		})
		expect((out as { tools: unknown[] }).tools).toHaveLength(3)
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
			access: 'read',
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
			access: 'read_write',
		})
		const tools = (out as { tools: Array<{ description: string }> }).tools
		for (const tool of tools) expect(tool.description).not.toContain('account:')
	})
})

describe('annotateToolsList on Dinero, booking switch off', () => {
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
	const ctx = { provider: 'dinero', providerLabel: 'Dinero', access: 'read_write' as const }
	const descriptions = (allowedTools: readonly string[]) =>
		Object.fromEntries(
			(
				annotateToolsList(result, { ...ctx, allowedTools }).result as {
					tools: Array<{ name: string; description: string }>
				}
			).tools.map((t) => [t.name, t.description]),
		)

	it('says a person books in Dinero and never points at BookVoucher', () => {
		const out = descriptions(['CreatePurchaseVoucher', 'get_purchase_voucher'])
		expect(out.CreatePurchaseVoucher).toContain('bogføres af en person i Dinero')
		expect(out.CreatePurchaseVoucher).toContain('Et købsbilag er enten et kontantkøb.')
		expect(out.get_purchase_voucher).toBe(
			'Henter alle detaljer om et købsbilag, herunder det versions-Timestamp, der skal bruges til betalinger (add_purchase_payment) og kreditering.',
		)
		for (const text of Object.values(out)) expect(text).not.toContain('BookVoucher')
	})

	it('leaves the text alone when the owner switched booking on', () => {
		const out = descriptions(['CreatePurchaseVoucher', 'get_purchase_voucher', 'BookVoucher'])
		expect(out.CreatePurchaseVoucher).toBe(create)
		expect(out.get_purchase_voucher).toBe(read)
	})

	it('leaves other providers alone', () => {
		const out = annotateToolsList(result, {
			...ctx,
			provider: 'custom-mcp',
			allowedTools: ['CreatePurchaseVoucher'],
		}).result as { tools: Array<{ description: string }> }
		expect(out.tools[0].description).toBe(create)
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
			access: 'read',
		})
		const tools = (
			out as {
				tools: Array<{ description: string; annotations: Record<string, unknown> }>
			}
		).tools
		expect(tools[0].description).toBe('List issues.')
		expect(tools[0].annotations.readOnlyHint).toBe(true)
		expect(tools[1].description).toContain('[Unavailable: needs write access to Linear')
		expect(tools[1].annotations).toMatchObject({ title: 'Create', readOnlyHint: false })
		expect(tools[2].annotations.readOnlyHint).toBe(true)
		// Everything else on the result is kept.
		expect((out as { nextCursor: string }).nextCursor).toBe('c1')
	})

	it('flags nothing for a read & write agent', () => {
		const { result: out } = annotateToolsList(result, {
			provider: 'linear',
			providerLabel: 'Linear',
			access: 'read_write',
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
				access,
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
			{ provider: 'linear', providerLabel: 'Linear', access: 'read_write' },
		)
		expect((out as { tools: Array<{ description: string }> }).tools[0].description).toBe('Drafts.')
	})

	it('hands back what the server itself said, to classify later calls with', () => {
		const { upstreamAnnotations } = annotateToolsList(result, {
			provider: 'linear',
			providerLabel: 'Linear',
			access: 'read',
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
		const read = decideToolCall({ ...base, args: args('call query-trends {}'), access: 'read' })
		expect(read).toMatchObject({ allowed: true, kind: 'read', innerTool: 'query-trends' })

		const denied = decideToolCall({
			...base,
			args: args('call dashboard-create {"name":"x"}'),
			access: 'read',
		})
		expect(denied.allowed).toBe(false)
		expect(denied.innerTool).toBe('dashboard-create')
		expect(denied.message).toContain('exec (dashboard-create) needs write access to PostHog')
		expect(denied.message).not.toContain('"name"')
	})

	it('lets Read & write do the write and refuses even a read at no access', () => {
		const write = args('call dashboard-create {}')
		expect(decideToolCall({ ...base, args: write, access: 'read_write' }).allowed).toBe(true)
		expect(decideToolCall({ ...base, args: args('help'), access: 'none' }).allowed).toBe(false)
	})

	it('lists exec as usable to a Read agent with the added line, and unavailable at no access', () => {
		type Listed = { tools: Array<{ description: string; annotations: { readOnlyHint: boolean } }> }
		const result = { tools: [{ name: 'exec', description: 'Run a command.' }] }
		const list = (access: 'none' | 'read' | 'read_write') =>
			(
				annotateToolsList(result, { provider: 'posthog', providerLabel: 'PostHog', access })
					.result as Listed
			).tools[0]

		expect(list('read').description).toBe(
			'Run a command. Read access: query and lookup commands run; create, update and delete commands are refused.',
		)
		expect(list('read').annotations.readOnlyHint).toBe(false)
		expect(list('none').description).toContain('[Unavailable: you have no access to PostHog.]')
		expect(list('read_write').description).toBe('Run a command.')
	})
})

describe('Gmail send tools', () => {
	const base = { provider: 'gmail', providerLabel: 'Gmail' }
	const levels = ['none', 'read', 'read_write'] as const

	it('refuses every listed send tool at every access level, pointing at gmail_send_email', () => {
		for (const toolName of GMAIL_SEND_TOOLS) {
			for (const access of levels) {
				const d = decideToolCall({ ...base, toolName, access })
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
			expect(decideToolCall({ ...base, toolName, access: 'read_write' }).allowed).toBe(false)
		}
	})

	it('does not touch the other Gmail tools, nor the same names on another provider', () => {
		for (const toolName of ['create_draft', 'update_draft', 'trash_message', 'create_label']) {
			expect(isGmailSendTool(toolName)).toBe(false)
			expect(decideToolCall({ ...base, toolName, access: 'read_write' }).allowed).toBe(true)
		}
		expect(decideToolCall({ ...base, toolName: 'search_threads', access: 'read' }).allowed).toBe(
			true,
		)
		expect(
			decideToolCall({
				provider: 'linear',
				providerLabel: 'Linear',
				toolName: 'reply',
				access: 'read_write',
			}).allowed,
		).toBe(true)
	})

	it('marks the send tools unavailable in the tools list, even at read & write', () => {
		const tools = [...GMAIL_SEND_TOOLS, 'create_draft'].map((name) => ({ name, description: name }))
		const { result } = annotateToolsList(
			{ tools },
			{ provider: 'gmail', providerLabel: 'Gmail', access: 'read_write' },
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
