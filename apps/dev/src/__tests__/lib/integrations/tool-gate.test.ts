import type { Database } from '@maskin/db'
import type { GroupLevels } from '@maskin/db/schema'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const trackToolCalled = vi.fn(async () => {})
vi.mock('../../../lib/analytics/integration-events', () => ({
	trackIntegrationToolCalled: (...a: unknown[]) => trackToolCalled(...(a as [])),
}))

const recordEvent = vi.fn(async () => {})
vi.mock('../../../lib/events/record-event', () => ({
	recordEvent: (...a: unknown[]) => recordEvent(...(a as [])),
}))

import { MISSING_TOOL_BLOCK, buildAccessPreamble } from '../../../lib/integrations/access-preamble'
import {
	type AgentAccess,
	canDraft,
	canRead,
	canWrite,
	capForPilot,
	chatLiftLevel,
	effectiveAccess,
	effectiveLevel,
	flatLevels,
	liftForChat,
} from '../../../lib/integrations/agent-access'
import {
	accessDeniedMessage,
	allows,
	gateMcpServer,
	unavailableNote,
} from '../../../lib/integrations/tool-gate'
import { classifyLevel, classifyTool, providerHasDraft } from '../../../lib/integrations/tool-kinds'

describe('classifyTool', () => {
	it('uses the curated lists for our own providers and treats the rest as writes', () => {
		expect(classifyTool('slack', 'slack_get_channel_history')).toBe('read')
		expect(classifyTool('slack', 'slack_send_message')).toBe('write')
		// Joining a channel and opening a DM change state: writes.
		expect(classifyTool('slack', 'slack_join_channel')).toBe('write')
		expect(classifyTool('slack', 'slack_open_conversation')).toBe('write')
		expect(classifyTool('google-meet', 'google_meet__list_participants')).toBe('read')
		expect(classifyTool('google-meet', 'google_meet__create_space')).toBe('write')
	})

	it('classifies the five Drive reads as reads and everything else on Drive as a write', () => {
		for (const tool of [
			'search_files',
			'list_folder',
			'get_file_bytes',
			'get_document_structured',
			'get_sheet_range',
		]) {
			expect(classifyTool('google-drive', `google_drive__${tool}`), tool).toBe('read')
		}
		for (const tool of ['write_file', 'comment_on_document', 'watch_folder', 'brand_new_tool']) {
			expect(classifyTool('google-drive', `google_drive__${tool}`), tool).toBe('write')
		}
		// No annotation can talk a Drive tool into being a read.
		expect(classifyTool('google-drive', 'google_drive__write_file', { readOnlyHint: true })).toBe(
			'write',
		)
	})

	it('matches a LinkedIn verb behind its per-identity prefix', () => {
		expect(classifyTool('linkedin-unipile', 'linkedin-acc-me__get_profile')).toBe('read')
		expect(classifyTool('linkedin-unipile', 'linkedin-acc-me__publish_post')).toBe('write')
		expect(classifyTool('linkedin-unipile', 'linkedin-acc-me__send_connection_request')).toBe(
			'write',
		)
	})

	it('classifies the LinkedIn outreach reads as reads and its writes as writes', () => {
		for (const verb of [
			'list_sent_invitations',
			'list_user_posts',
			'get_company',
			'get_inmail_balance',
		]) {
			expect(classifyTool('linkedin-unipile', `linkedin-acc-me__${verb}`), verb).toBe('read')
		}
		for (const verb of ['withdraw_invitation', 'react_to_post', 'send_inmail']) {
			expect(classifyTool('linkedin-unipile', `linkedin-acc-me__${verb}`), verb).toBe('write')
		}
	})

	it('fails closed on a tool nobody classified, even if its name or annotation looks like a read', () => {
		expect(classifyTool('slack', 'slack_brand_new_tool')).toBe('write')
		expect(classifyTool('slack', 'slack_list_everything', { readOnlyHint: true })).toBe('write')
	})

	it('trusts a hosted server read-only hint, but never a missing or destructive one', () => {
		expect(classifyTool('linear', 'anything', { readOnlyHint: true })).toBe('read')
		expect(classifyTool('linear', 'get_issue', { destructiveHint: true })).toBe('write')
		expect(classifyTool('linear', 'frobnicate')).toBe('write')
	})

	it('falls back to read-looking names for hosted servers, but not when a write word is in them', () => {
		expect(classifyTool('linear', 'list_issues')).toBe('read')
		expect(classifyTool('gmail', 'search_threads')).toBe('read')
		expect(classifyTool('linear', 'get_or_create_label')).toBe('write')
		expect(classifyTool('github', 'list_and_delete_branches')).toBe('write')
		expect(classifyTool('github', 'create_pull_request')).toBe('write')
		expect(classifyTool('github', 'merge_pull_request')).toBe('write')
	})
})

describe('tool levels', () => {
	it('places Gmail by exact name: six reads, create_draft as the one draft, the rest full', () => {
		for (const name of [
			'get_draft',
			'get_message',
			'get_thread',
			'list_drafts',
			'list_labels',
			'search_threads',
		]) {
			expect(classifyLevel('gmail', name), name).toBe('read')
		}
		expect(classifyLevel('gmail', 'create_draft')).toBe('draft')
		for (const name of [
			'label_message',
			'trash_thread',
			'create_label',
			'mark_message_spam',
			'gmail_send_email',
			'a_tool_google_adds_later',
		]) {
			expect(classifyLevel('gmail', name), name).toBe('full')
		}
	})

	it('never lets an annotation or a read-looking name make a Gmail tool lower than listed', () => {
		expect(classifyLevel('gmail', 'get_everything', { readOnlyHint: true })).toBe('full')
		expect(classifyLevel('gmail', 'create_draft', { readOnlyHint: true })).toBe('draft')
		expect(classifyLevel('gmail', 'trash_thread', { readOnlyHint: true })).toBe('full')
	})

	it('offers Draft only on a provider with at least one draft tool', () => {
		expect(providerHasDraft('gmail')).toBe(true)
		expect(providerHasDraft('dinero')).toBe(true)
		for (const provider of ['linear', 'posthog', 'google-calendar', 'toString']) {
			expect(providerHasDraft(provider), provider).toBe(false)
		}
		// The providers that send have Draft through their send tools: the send gate decides.
		for (const provider of ['gmail', 'resend', 'linkedin-unipile', 'slack']) {
			expect(providerHasDraft(provider), provider).toBe(true)
		}
		// Every other provider's tools are read or full, whatever they are called.
		expect(classifyLevel('dinero', 'CreateFinanceVoucher')).toBe('draft')
		expect(classifyLevel('dinero', 'BookVoucher')).toBe('full')
	})
})

describe('send tools are Draft tools', () => {
	it('places the Slack and LinkedIn send tools at Draft, and their other writes at full', () => {
		for (const name of ['slack_send_message', 'slack_update_message']) {
			expect(classifyLevel('slack', name), name).toBe('draft')
		}
		for (const name of ['slack_delete_message', 'slack_add_reaction', 'slack_join_channel']) {
			expect(classifyLevel('slack', name), name).toBe('full')
		}
		for (const verb of [
			'publish_post',
			'comment_on_post',
			'reply_to_comment',
			'edit_post',
			'send_message',
			'reply',
			'send_connection_request',
		]) {
			expect(classifyLevel('linkedin-unipile', `linkedin-acc-personal__${verb}`), verb).toBe(
				'draft',
			)
		}
		for (const verb of ['delete_post', 'withdraw_invitation']) {
			expect(classifyLevel('linkedin-unipile', `linkedin-acc-personal__${verb}`), verb).toBe('full')
		}
	})

	it("keeps Resend's own send tools at full, so a Draft agent is sent to resend_send_email", () => {
		for (const name of [
			'send-email',
			'send-batch-emails',
			'send-broadcast',
			'reply-to-inbox-thread-email',
		]) {
			expect(classifyLevel('resend', name), name).toBe('full')
		}
	})
})

describe('access levels', () => {
	it.each<[AgentAccess, boolean, boolean, boolean]>([
		['none', false, false, false],
		['read', true, false, false],
		['draft', true, true, false],
		['read_write', true, true, true],
	])('%s: can read %s, can draft %s, can write (Full) %s', (access, read, draft, write) => {
		expect(canRead(access)).toBe(read)
		expect(canDraft(access)).toBe(draft)
		expect(canWrite(access)).toBe(write)
	})

	it('allows the tools at or below its own level and refuses the ones above', () => {
		const matrix: Array<[AgentAccess, boolean, boolean, boolean]> = [
			['none', false, false, false],
			['read', true, false, false],
			['draft', true, true, false],
			['read_write', true, true, true],
		]
		for (const [access, read, draft, full] of matrix) {
			expect(allows(access, 'read'), `${access} read`).toBe(read)
			expect(allows(access, 'draft'), `${access} draft`).toBe(draft)
			expect(allows(access, 'full'), `${access} full`).toBe(full)
			// The old two-way kind still means: a write is full.
			expect(allows(access, 'write'), `${access} write`).toBe(full)
		}
	})

	it('lifts a chat Allow to Draft where the provider has Draft, else to Full, and never lowers', () => {
		expect(chatLiftLevel('gmail')).toBe('draft')
		for (const provider of ['google-calendar', 'google-meet', 'linear']) {
			expect(chatLiftLevel(provider), provider).toBe('read_write')
		}
		expect(liftForChat('read', 'gmail')).toBe('draft')
		expect(liftForChat('none', 'gmail')).toBe('draft')
		expect(liftForChat('draft', 'gmail')).toBe('draft')
		expect(liftForChat('read_write', 'gmail')).toBe('read_write')
		expect(liftForChat('read', 'linear')).toBe('read_write')
	})

	it('caps Full at Draft for a send under a flow in pilot, only where Draft exists, and never raises', () => {
		expect(capForPilot('read_write', 'gmail', true)).toBe('draft')
		expect(capForPilot('read_write', 'gmail', false)).toBe('read_write')
		// No Draft on Linear: its writes wait through the pilot hold instead.
		expect(capForPilot('read_write', 'linear', true)).toBe('read_write')
		expect(capForPilot('read', 'gmail', true)).toBe('read')
		expect(capForPilot('draft', 'gmail', true)).toBe('draft')
	})

	it('resolves from a grant, the default, and the Keychain rule', () => {
		const reg = { providerMode: 'registered' as const, defaultAgentAccess: 'read' as const }
		expect(effectiveAccess(reg, null)).toBe('read')
		expect(effectiveAccess({ ...reg, defaultAgentAccess: 'none' }, null)).toBe('none')
		expect(effectiveAccess(reg, 'read_write')).toBe('read_write')
		// A saved key or login is on or off: its own entry, else its default (none unless set to read).
		const login = { ...reg, providerMode: 'byo_login' as const }
		expect(effectiveAccess({ ...login, defaultAgentAccess: 'none' }, null)).toBe('none')
		expect(effectiveAccess({ ...login, defaultAgentAccess: 'read' }, null)).toBe('read_write')
		expect(effectiveAccess({ ...login, defaultAgentAccess: 'read' }, 'none')).toBe('none')
	})
})

describe('refusal messages', () => {
	it('say what was needed, what the agent has, and who can change it', () => {
		const msg = accessDeniedMessage({
			providerLabel: 'Slack',
			toolName: 'slack_send_message',
			kind: 'write',
			access: 'read',
		})
		expect(msg).toContain('slack_send_message needs Full access to Slack')
		expect(msg).toContain('"Read"')
		expect(msg).toContain('do not retry')
		expect(msg).toContain('Settings → Integrations')
		// In a chat the agent asks with a card, naming the level the call needed.
		expect(msg).toContain('request_integration_access for Slack with level "read_write"')
	})

	it('asks for the lowest level the call needed: Draft for a draft tool, Read for a read', () => {
		const ask = (kind: 'read' | 'draft' | 'write') =>
			accessDeniedMessage({ providerLabel: 'Gmail', toolName: 't', kind, access: 'none' })
		expect(ask('draft')).toContain('request_integration_access for Gmail with level "draft"')
		expect(ask('read')).toContain('request_integration_access for Gmail with level "read"')
	})

	it('names a missing grant plainly', () => {
		expect(unavailableNote('Slack', 'read', 'none')).toBe(
			'[Unavailable: you have no access to Slack.]',
		)
		expect(unavailableNote('Slack', 'write', 'read')).toContain('needs Full access')
	})
})

describe('gateMcpServer (through a real MCP client)', () => {
	const gateCfg = (access: AgentAccess) => ({
		db: {} as Database,
		workspaceId: 'ws-1',
		actorId: 'agent-1',
		integrationId: 'int-1',
		provider: 'slack',
		providerLabel: 'Slack',
		levels: flatLevels(access),
	})

	async function connect(access: AgentAccess) {
		const server = new McpServer({ name: 'test', version: '0.0.0' })
		gateMcpServer(server, gateCfg(access))
		const reads = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'channels' }] }))
		const writes = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'sent' }] }))
		server.registerTool(
			'slack_list_channels',
			{ description: 'List channels.', inputSchema: { q: z.string().optional() } },
			reads,
		)
		server.registerTool(
			'slack_send_message',
			{ description: 'Send a message.', inputSchema: { text: z.string() } },
			writes,
		)
		server.registerTool('slack_delete_message', { description: 'Delete a message.' }, writes)
		const client = new Client({ name: 'c', version: '0.0.0' })
		const [a, b] = InMemoryTransport.createLinkedPair()
		await Promise.all([server.connect(a), client.connect(b)])
		return { client, reads, writes }
	}

	beforeEach(() => recordEvent.mockClear())

	it('lets a read & write agent call everything', async () => {
		const { client, reads, writes } = await connect('read_write')
		expect(
			(await client.callTool({ name: 'slack_list_channels', arguments: {} })).isError,
		).toBeFalsy()
		expect(
			(await client.callTool({ name: 'slack_send_message', arguments: { text: 'hi' } })).isError,
		).toBeFalsy()
		expect(reads).toHaveBeenCalledOnce()
		expect(writes).toHaveBeenCalledOnce()
		expect(recordEvent).not.toHaveBeenCalled()
	})

	it('refuses a write for a read-only agent with a clear message, never running the handler', async () => {
		const { client, reads, writes } = await connect('read')
		expect(
			(await client.callTool({ name: 'slack_list_channels', arguments: {} })).isError,
		).toBeFalsy()
		const denied = await client.callTool({ name: 'slack_send_message', arguments: { text: 'hi' } })
		expect(denied.isError).toBe(true)
		// A send tool sits at Draft, so a Read agent is told it needs Draft.
		expect(JSON.stringify(denied.content)).toContain('needs Draft access to Slack')
		expect(reads).toHaveBeenCalledOnce()
		expect(writes).not.toHaveBeenCalled()
		expect(recordEvent).toHaveBeenCalledOnce()
		expect(recordEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: 'agent_access_denied',
				entityId: 'int-1',
				actorId: 'agent-1',
				data: expect.objectContaining({
					tool: 'slack_send_message',
					kind: 'write',
					access: 'read',
				}),
			}),
		)
	})

	it('lets a Draft agent call a send tool, since the send gate then holds it for approval', async () => {
		const { client, writes } = await connect('draft')
		const sent = await client.callTool({ name: 'slack_send_message', arguments: { text: 'hi' } })
		expect(sent.isError).toBeFalsy()
		expect(writes).toHaveBeenCalledOnce()
	})

	it('refuses a full tool for a Draft agent, saying it needs Full access and what the agent has', async () => {
		const { client, reads, writes } = await connect('draft')
		expect(
			(await client.callTool({ name: 'slack_list_channels', arguments: {} })).isError,
		).toBeFalsy()
		const denied = await client.callTool({ name: 'slack_delete_message', arguments: {} })
		expect(denied.isError).toBe(true)
		const text = (denied.content as Array<{ text: string }>)[0]?.text ?? ''
		expect(text).toContain('slack_delete_message needs Full access to Slack deletes')
		expect(text).toContain('Your access to Slack deletes is "Draft"')
		expect(reads).toHaveBeenCalledOnce()
		expect(writes).not.toHaveBeenCalled()
		const { tools } = await client.listTools()
		expect(tools.find((t) => t.name === 'slack_delete_message')?.description).toContain(
			'[Unavailable: needs Full access to Slack deletes; your access is "Draft".]',
		)
	})

	it('refuses everything for an agent with no access', async () => {
		const { client, reads, writes } = await connect('none')
		for (const name of ['slack_list_channels', 'slack_send_message']) {
			const res = await client.callTool({ name, arguments: { text: 'x' } })
			expect(res.isError).toBe(true)
			expect(JSON.stringify(res.content)).toContain('no access to Slack')
		}
		expect(reads).not.toHaveBeenCalled()
		expect(writes).not.toHaveBeenCalled()
	})

	it('says so in the tool list before the agent tries, and marks reads read-only', async () => {
		const { client } = await connect('read')
		const { tools } = await client.listTools()
		const send = tools.find((t) => t.name === 'slack_send_message')
		const list = tools.find((t) => t.name === 'slack_list_channels')
		expect(send?.description).toContain('[Unavailable: needs Draft access to Slack')
		expect(list?.description).toBe('List channels.')
		expect(list?.annotations?.readOnlyHint).toBe(true)
		expect(send?.annotations?.readOnlyHint).toBe(false)
	})

	it('counts each refusal once as a denied tool call, with the code and the level and no text', async () => {
		trackToolCalled.mockClear()
		const { client } = await connect('read')
		await client.callTool({ name: 'slack_send_message', arguments: { text: 'secret text' } })

		expect(trackToolCalled).toHaveBeenCalledOnce()
		expect(trackToolCalled).toHaveBeenCalledWith({
			provider: 'slack',
			tool: 'slack_send_message',
			outcome: 'denied',
			errorCode: 'ACCESS_LEVEL',
			actorId: 'agent-1',
			sessionId: null,
			workspaceId: 'ws-1',
			accessLevel: 'read',
			integrationId: 'int-1',
		})
	})

	it('does not count a call that was let through as denied', async () => {
		trackToolCalled.mockClear()
		const { client } = await connect('read_write')
		await client.callTool({ name: 'slack_send_message', arguments: { text: 'hi' } })
		expect(trackToolCalled).not.toHaveBeenCalled()
	})

	it('still returns the refusal when the audit event cannot be written', async () => {
		recordEvent.mockRejectedValueOnce(new Error('db down'))
		const { client } = await connect('read')
		const denied = await client.callTool({ name: 'slack_send_message', arguments: { text: 'hi' } })
		expect(denied.isError).toBe(true)
	})
})

describe('buildAccessPreamble', () => {
	const row = (provider: string, access: AgentAccess, providerMode = 'registered') =>
		({
			integrationId: `${provider}-${access}`,
			provider,
			providerMode,
			displayName: null,
			access,
			exposed: true,
		}) as Parameters<typeof buildAccessPreamble>[0][number]

	it('is empty when nothing is connected, so a bare workspace adds no text', () => {
		expect(buildAccessPreamble([])).toBe('')
	})

	it('tells an agent with a saved key where the key is, and that it calls the API itself', () => {
		const text = buildAccessPreamble([
			{ ...row('custom', 'read_write', 'byo_apikey'), displayName: 'danskcvrapi' },
		])
		expect(text).toContain('## Integration access')
		expect(text).toContain('danskcvrapi: a saved API key')
		expect(text).toContain('KEYCHAIN_BYO_APIKEY_DANSKCVRAPI')
		expect(text).toContain("call the service's own API with the key")
	})

	it('tells an agent with a saved login to type it on its computer, never from the environment', () => {
		const text = buildAccessPreamble([
			{ ...row('custom', 'read_write', 'byo_login'), displayName: 'e-conomic' },
		])
		expect(text).toContain('e-conomic: a saved login')
		expect(text).toContain('never in your environment')
		expect(text).toContain('desktop_type')
		expect(text).toContain('{{keychain:e-conomic.username}}')
		expect(text).toContain('{{keychain:e-conomic.password}}')
		expect(text).not.toContain('KEYCHAIN_BYO_LOGIN')
	})

	it('leaves out a saved key or login the agent has no access to, is not exposed, or cannot be named', () => {
		expect(
			buildAccessPreamble([{ ...row('custom', 'none', 'byo_apikey'), displayName: 'Visma' }]),
		).toBe('')
		expect(
			buildAccessPreamble([
				{ ...row('custom', 'read_write', 'byo_apikey'), displayName: 'Visma', exposed: false },
			]),
		).toBe('')
		expect(
			buildAccessPreamble([{ ...row('custom', 'read_write', 'byo_apikey'), displayName: '🔑' }]),
		).toBe('')
		expect(
			buildAccessPreamble([{ ...row('custom', 'read_write', 'byo_login'), displayName: '🔑' }]),
		).toBe('')
	})

	it('lists each integration with the level, and tells the agent what to do on a refusal', () => {
		const text = buildAccessPreamble([
			row('slack', 'read'),
			row('linear', 'read_write'),
			row('gmail', 'none'),
		])
		expect(text).toContain('## Integration access')
		expect(text).toContain('- Slack: Read (read tools only')
		expect(text).toMatch(/- linear: Full access/i)
		expect(text).toMatch(/- gmail: No access/i)
		expect(text).toContain('do not retry the same call')
		expect(text).not.toContain('workaround')
		expect(text.endsWith('\n\n')).toBe(true)
	})

	it('lists the action groups that differ from the level, and only those', () => {
		const groups: GroupLevels = { posts: 'read_write', messages: 'draft', comments: 'read' }
		const li = { ...row('linkedin-unipile', 'read'), groups }
		const text = buildAccessPreamble([li])
		// Comments are at Read like the level, so they are not listed.
		expect(text).toContain('Per action: Posts: Full access; Messages: Draft.')
		expect(text).not.toContain('Comments:')
		// A group at Draft inside a Read row is the only part that waits for a person.
		expect(text).toContain('You are on Draft for: LinkedIn messages.')
	})

	it('says nothing about groups when every group follows the level', () => {
		const text = buildAccessPreamble([row('linkedin-unipile', 'read_write')])
		expect(text).not.toContain('Per action')
		expect(text).not.toContain('## Sending')
	})

	it('points an agent with a person to ask at the missing-tool steps, others at Settings', () => {
		const rows = [row('slack', 'read')]
		const withPerson = buildAccessPreamble(rows, { personReachable: true })
		expect(withPerson).toContain(
			'follow "When a tool, integration, login or permission is missing" below',
		)
		expect(withPerson).not.toContain('Settings')
		const alone = buildAccessPreamble(rows)
		expect(alone).toContain('a workspace admin can change it under Settings')
		expect(alone).not.toContain('Tell the person')
	})

	it('names the card tools in the missing-tool steps', () => {
		for (const tool of [
			'list_integrations',
			'list_keychain_credentials',
			'list_integration_providers',
			'request_keychain_access',
			'request_keychain_credential',
			'connect_integration',
			'request_integration_access',
			'desktop_run',
			'show_computer',
		]) {
			expect(MISSING_TOOL_BLOCK).toContain(tool)
		}
		expect(MISSING_TOOL_BLOCK).toContain('Never answer "I can\'t"')
		expect(MISSING_TOOL_BLOCK.endsWith('\n\n')).toBe(true)
	})

	it('says what Draft does, and that a saved Gmail draft is not a sent email', () => {
		const text = buildAccessPreamble([
			row('gmail', 'draft' as never),
			row('dinero', 'draft' as never),
		])
		expect(text).toMatch(/- dinero: Draft \(prepares, a person checks it in the product\)/i)
		expect(text).toMatch(/- gmail: Draft \(read tools, drafts, and sends that wait for a person/i)
		expect(text).toContain('A saved draft is not a sent email')
	})

	it('does not tell a Full access agent that its emails wait for a person', () => {
		const text = buildAccessPreamble([row('gmail', 'read_write')])
		expect(text).toMatch(/- gmail: Full access \(also sends, posts, books and deletes\)/i)
		expect(text).not.toContain('has to approve')
		expect(text).not.toContain('## Sending')
	})

	it('names the integrations on Draft where something is sent, and nothing else, in a Sending note', () => {
		const text = buildAccessPreamble([
			row('gmail', 'draft'),
			row('linkedin-unipile', 'draft'),
			row('slack', 'read_write'),
			row('github', 'read'),
		])
		expect(text).toContain('## Sending')
		expect(text).toMatch(
			/You are on Draft for: .*Gmail.*LinkedIn|You are on Draft for: .*LinkedIn.*Gmail/,
		)
		expect(text).toContain('approve_draft_from_chat')
		expect(text).not.toMatch(/on Draft for: .*Slack/)
		// Draft where something is sent says the sends wait for a person, not that they are refused.
		expect(text).toContain('sends that wait for a person to approve the exact text')
	})

	it('adds no Sending note when no integration that sends is on Draft', () => {
		const text = buildAccessPreamble([
			row('gmail', 'read_write'),
			row('slack', 'read'),
			row('dinero', 'draft'),
		])
		expect(text).not.toContain('## Sending')
	})

	it('tells a Gmail writer to say drafted for a draft and sent only with a message id', () => {
		const text = buildAccessPreamble([row('gmail', 'read_write')])
		expect(text).toContain('report "drafted" for a draft')
		expect(text).toContain('gmail_send_email returns a message id')
		expect(buildAccessPreamble([row('gmail', 'read')])).not.toContain('drafted')
	})

	it('folds several accounts of one provider into one line when they differ', () => {
		const text = buildAccessPreamble([row('github', 'read_write'), row('github', 'read')])
		expect(text.match(/- github:/gi)).toHaveLength(1)
		expect(text).toContain('on some accounts')
	})
})

describe('effectiveLevel', () => {
	const gmail = {
		provider: 'gmail',
		keychain: false,
		groups: {},
		chatAllowed: false,
		inPilot: false,
	}
	const calendar = { ...gmail, provider: 'google-calendar' }

	it('is the integration level for any tool, and for the integration as a whole', () => {
		for (const tool of ['create_draft', 'gmail_send_email', 'anything', null]) {
			expect(effectiveLevel({ ...gmail, saved: 'read' }, tool)).toBe('read')
			expect(effectiveLevel({ ...gmail, saved: 'read_write' }, tool)).toBe('read_write')
			expect(effectiveLevel({ ...gmail, saved: 'none' }, tool)).toBe('none')
		}
	})

	it('lifts for an Allow in this chat: to Draft where the provider has Draft, else to Full', () => {
		expect(effectiveLevel({ ...gmail, saved: 'read', chatAllowed: true }, 'create_draft')).toBe(
			'draft',
		)
		expect(effectiveLevel({ ...calendar, saved: 'read', chatAllowed: true }, 'create_event')).toBe(
			'read_write',
		)
		// A saved key or login is on or off: an Allow turns it on.
		expect(
			effectiveLevel(
				{
					provider: 'byo',
					keychain: true,
					saved: 'none',
					groups: {},
					chatAllowed: true,
					inPilot: false,
				},
				null,
			),
		).toBe('read_write')
	})

	it('caps Full at Draft for a send in pilot, where the provider has Draft, and never raises', () => {
		expect(
			effectiveLevel({ ...gmail, saved: 'read_write', inPilot: true }, 'gmail_send_email'),
		).toBe('draft')
		expect(
			effectiveLevel({ ...calendar, saved: 'read_write', inPilot: true }, 'create_event'),
		).toBe('read_write')
		expect(effectiveLevel({ ...gmail, saved: 'read', inPilot: true }, 'gmail_send_email')).toBe(
			'read',
		)
	})
})

describe('gateMcpServer judges each tool at the level for that tool', () => {
	it('asks the resolver for the tool it registers and refuses the one it puts below', async () => {
		const asked: Array<string | null> = []
		const server = new McpServer({ name: 'test', version: '0.0.0' })
		gateMcpServer(server, {
			db: {} as Database,
			workspaceId: 'ws-1',
			actorId: 'agent-1',
			integrationId: 'int-1',
			provider: 'slack',
			providerLabel: 'Slack',
			levels: {
				provider: 'slack',
				forTool: (tool) => {
					asked.push(tool)
					return tool === 'slack_send_message' ? 'read_write' : 'read'
				},
			},
		})
		const sent = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'sent' }] }))
		const reacted = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }))
		server.registerTool('slack_send_message', { description: 'Send.' }, sent)
		server.registerTool('slack_delete_message', { description: 'Delete.' }, reacted)
		const client = new Client({ name: 'c', version: '0.0.0' })
		const [a, b] = InMemoryTransport.createLinkedPair()
		await Promise.all([server.connect(a), client.connect(b)])
		expect(
			(await client.callTool({ name: 'slack_send_message', arguments: {} })).isError,
		).toBeFalsy()
		expect((await client.callTool({ name: 'slack_delete_message', arguments: {} })).isError).toBe(
			true,
		)
		expect(asked).toEqual(['slack_send_message', 'slack_delete_message'])
		expect(reacted).not.toHaveBeenCalled()
	})
})
