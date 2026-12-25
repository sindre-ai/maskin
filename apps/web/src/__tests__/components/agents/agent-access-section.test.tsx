import { AgentAccessSection } from '@/components/agents/agent-access-section'
import { type ActorResponse, type AgentAccessView, ApiError } from '@/lib/api'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const setGrant = vi.fn()
const removeGrant = vi.fn()
let view: AgentAccessView | undefined
vi.mock('@/hooks/use-integrations', () => ({
	useAgentAccess: () => ({ data: view }),
	useSetAgentGrant: () => ({ mutate: setGrant, isPending: false }),
	useRemoveAgentGrant: () => ({ mutate: removeGrant, isPending: false }),
	useRemoveChatGrant: () => ({ mutate: vi.fn(), isPending: false }),
}))

const updateActor = vi.fn()
vi.mock('@/hooks/use-actors', () => ({
	useUpdateActor: () => ({ mutate: updateActor, isPending: false }),
}))

let role = 'member'
vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	// Keep the real WorkspaceContext: useCanWrite reads it directly.
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({ workspace: { role }, workspaceId: 'ws-1' }),
}))
vi.mock('@/lib/auth', () => ({ getStoredActor: () => ({ id: 'human-1', type: 'human' }) }))

const agent = { id: 'agent-1', name: 'Reviewer', type: 'agent' } as ActorResponse

function data(over: Partial<AgentAccessView> = {}): AgentAccessView {
	return {
		maskin_mcp: { name: 'Maskin', access: 'read_write', locked: true },
		integrations: [
			{
				integration_id: 'int-linear',
				provider: 'linear',
				name: 'Linear',
				access: 'read',
				source: 'default',
				default_access: 'read',
				server_attached: true,
				created_by: 'human-1',
				kind: 'integration',
				gated: false,
			},
		],
		credentials: [
			{
				integration_id: 'int-stripe',
				name: 'Stripe',
				kind: 'api_key',
				has_access: false,
				default_access: 'none',
				scope: null,
				chat_count: 0,
				created_by: 'human-1',
			},
		],
		...over,
	}
}

beforeEach(() => {
	vi.clearAllMocks()
	role = 'member'
	view = data()
})

describe('AgentAccessSection', () => {
	it('says an agent that may send email has no mailbox', () => {
		view = data({ mailbox_missing: true })
		render(<AgentAccessSection agent={agent} />)
		expect(screen.getByRole('status')).toHaveTextContent(
			'No mailbox is set for this agent, so it cannot send email from its own address.',
		)
	})

	it('shows no mailbox notice for an agent that has one', () => {
		view = data({ mailbox_missing: false })
		render(<AgentAccessSection agent={agent} />)
		expect(screen.queryByRole('status')).toBeNull()
	})

	describe('the mailbox field', () => {
		const field = () => screen.queryByRole('textbox', { name: 'Mailbox address' })

		it('is shown to an admin or owner, beside the no-mailbox notice', () => {
			view = data({ mailbox_missing: true })
			for (const r of ['admin', 'owner']) {
				role = r
				const { unmount } = render(<AgentAccessSection agent={agent} />)
				expect(field()).toBeInTheDocument()
				unmount()
			}
		})

		it('is hidden from a member, and when the agent already has a mailbox', () => {
			view = data({ mailbox_missing: true })
			role = 'member'
			const { unmount } = render(<AgentAccessSection agent={agent} />)
			expect(field()).toBeNull()
			unmount()

			role = 'admin'
			view = data({ mailbox_missing: false })
			render(<AgentAccessSection agent={agent} />)
			expect(field()).toBeNull()
		})

		it('saves the trimmed address for this agent', async () => {
			role = 'admin'
			view = data({ mailbox_missing: true })
			const user = userEvent.setup()
			render(<AgentAccessSection agent={agent} />)
			expect(screen.getByRole('button', { name: 'Save mailbox' })).toBeDisabled()
			await user.type(field() as HTMLElement, ' rune@maskin.io ')
			await user.click(screen.getByRole('button', { name: 'Save mailbox' }))
			expect(updateActor).toHaveBeenCalledWith(
				{ id: 'agent-1', data: { mailbox: 'rune@maskin.io' } },
				expect.any(Object),
			)
			expect(screen.queryByRole('alert')).toBeNull()
		})

		it.each([
			[400, 'That is not a valid address'],
			[409, 'Another agent already uses that address'],
			[500, 'Could not save the mailbox'],
		])('says in plain words what a %s means', async (status, text) => {
			role = 'admin'
			view = data({ mailbox_missing: true })
			updateActor.mockImplementation((_vars, opts) => opts.onError(new ApiError(status, 'x')))
			const user = userEvent.setup()
			render(<AgentAccessSection agent={agent} />)
			await user.type(field() as HTMLElement, 'rune@maskin.io')
			await user.click(screen.getByRole('button', { name: 'Save mailbox' }))
			expect(await screen.findByRole('alert')).toHaveTextContent(text)
		})
	})

	it('shows each tool and credential by name only, with no second line', () => {
		render(<AgentAccessSection agent={agent} />)
		expect(screen.getByText('Linear')).toBeInTheDocument()
		expect(screen.queryByText('Tools attached')).toBeNull()
		expect(screen.getByRole('combobox', { name: 'Access to Linear' })).toHaveTextContent(
			'Default (Read)',
		)
		expect(screen.getByText('Stripe')).toBeInTheDocument()
		expect(screen.queryByText(/API key/)).toBeNull()
	})

	it('reads an explicit grant by its level', () => {
		view = data({
			integrations: [
				{
					integration_id: 'int-linear',
					provider: 'linear',
					name: 'Linear',
					access: 'none',
					source: 'default',
					default_access: 'none',
					server_attached: false,
					created_by: 'human-1',
					kind: 'integration',
					gated: false,
				},
			],
		})
		render(<AgentAccessSection agent={agent} />)
		expect(screen.queryByText('No tools attached')).toBeNull()
		expect(screen.getByRole('combobox', { name: 'Access to Linear' })).toHaveTextContent(
			'Default (No access)',
		)
	})

	it('sets a level, or goes back to the default, through the same grant hooks as the other pages', async () => {
		const user = userEvent.setup()
		render(<AgentAccessSection agent={agent} />)
		await user.click(screen.getByRole('combobox', { name: 'Access to Linear' }))
		await user.click(await screen.findByRole('option', { name: 'Full access' }))
		expect(setGrant).toHaveBeenCalledWith({ actorId: 'agent-1', access: 'read_write' })

		view = data({
			integrations: [{ ...data().integrations[0], source: 'grant', access: 'read_write' }],
		})
		const second = render(<AgentAccessSection agent={agent} />)
		await user.click(second.getAllByRole('combobox', { name: 'Access to Linear' })[1])
		await user.click(await screen.findByRole('option', { name: 'Default (Read)' }))
		expect(removeGrant).toHaveBeenCalledWith('agent-1')
	})

	it('turns a saved credential on and off for this agent', async () => {
		const user = userEvent.setup()
		render(<AgentAccessSection agent={agent} />)
		await user.click(screen.getByRole('switch', { name: 'Stripe for this agent' }))
		expect(setGrant).toHaveBeenCalledWith({ actorId: 'agent-1', access: 'read_write' })
	})

	it('takes an agent off an integration with No access, without touching the others', async () => {
		const user = userEvent.setup()
		render(<AgentAccessSection agent={agent} />)
		await user.click(screen.getByRole('combobox', { name: 'Access to Linear' }))
		await user.click(await screen.findByRole('option', { name: 'No access' }))
		expect(setGrant).toHaveBeenCalledWith({ actorId: 'agent-1', access: 'none' })
	})

	it('offers Read, Full access and No access, and no Write-only level', async () => {
		const user = userEvent.setup()
		render(<AgentAccessSection agent={agent} />)
		await user.click(screen.getByRole('combobox', { name: 'Access to Linear' }))
		const options = (await screen.findAllByRole('option')).map((o) => o.textContent)
		expect(options).toEqual([
			'Default (Read)Read tools only; write tools are refused',
			'ReadRead tools only; write tools are refused',
			'Full accessAlso sends, posts, books and deletes',
			'No accessNo tools',
		])
	})

	it('is read-only for someone who did not connect it and is not an admin', () => {
		view = data({
			integrations: [{ ...data().integrations[0], created_by: 'someone-else' }],
			credentials: [{ ...data().credentials[0], created_by: 'someone-else' }],
		})
		render(<AgentAccessSection agent={agent} />)
		expect(screen.getByRole('combobox', { name: 'Access to Linear' })).toBeDisabled()
		expect(screen.getByRole('switch', { name: 'Stripe for this agent' })).toBeDisabled()
	})

	it('labels the list Tools, with no separate Integrations label, and lists Maskin with nothing to switch', () => {
		view = data({ integrations: [], credentials: [] })
		render(<AgentAccessSection agent={agent} />)
		expect(screen.getByText('Tools', { selector: '.settings-label' })).toBeInTheDocument()
		expect(screen.queryByText('Integrations', { selector: '.settings-label' })).toBeNull()
		const tools = screen.getByRole('list', { name: 'Tools' })
		expect(within(tools).getByText('Maskin')).toBeInTheDocument()
		expect(within(tools).queryByText(/Every agent has it/)).toBeNull()
		expect(within(tools).getByText('Full access')).toBeInTheDocument()
		expect(within(tools).queryByRole('switch')).not.toBeInTheDocument()
		expect(within(tools).queryByRole('combobox')).not.toBeInTheDocument()
	})

	describe('a custom tool server', () => {
		const server = (over: Record<string, unknown> = {}) => ({
			...data().integrations[0],
			integration_id: 'int-docs',
			provider: 'custom-mcp',
			name: 'Docs search',
			access: 'none' as const,
			source: 'default' as const,
			default_access: 'none' as const,
			kind: 'tool_server' as const,
			gated: false,
			...over,
		})

		it('is on or off, not a level, when it runs inside the agent', () => {
			view = data({ integrations: [server()] })
			render(<AgentAccessSection agent={agent} />)
			const tools = screen.getByRole('list', { name: 'Tools' })
			expect(within(tools).getByText('Docs search')).toBeInTheDocument()
			expect(within(tools).queryByText('Off')).toBeNull()
			expect(screen.queryByRole('combobox', { name: 'Access to Docs search' })).toBeNull()
		})

		it('has the same levels as an integration when Maskin sits in front of it', async () => {
			view = data({ integrations: [server({ gated: true, access: 'read', source: 'grant' })] })
			render(<AgentAccessSection agent={agent} />)
			const select = screen.getByRole('combobox', { name: 'Access to Docs search' })
			expect(select).toHaveTextContent('Read')
			expect(screen.queryByRole('switch', { name: 'Docs search for this agent' })).toBeNull()
			await userEvent.setup().click(select)
			await userEvent.setup().click(await screen.findByRole('option', { name: 'Full access' }))
			expect(setGrant).toHaveBeenCalledWith({ actorId: 'agent-1', access: 'read_write' })
		})

		it('turns on with its own grant when the default is off', async () => {
			view = data({ integrations: [server()] })
			render(<AgentAccessSection agent={agent} />)
			await userEvent
				.setup()
				.click(screen.getByRole('switch', { name: 'Docs search for this agent' }))
			expect(setGrant).toHaveBeenCalledWith({ actorId: 'agent-1', access: 'read_write' })
		})

		it('turns off with a No access grant when it is on for every agent', async () => {
			view = data({
				integrations: [server({ access: 'read', default_access: 'read', server_attached: true })],
			})
			render(<AgentAccessSection agent={agent} />)
			expect(screen.queryByText('On for all agents')).toBeNull()
			await userEvent
				.setup()
				.click(screen.getByRole('switch', { name: 'Docs search for this agent' }))
			expect(setGrant).toHaveBeenCalledWith({ actorId: 'agent-1', access: 'none' })
		})

		it('drops the grant when the choice matches the default', async () => {
			// An explicit On while the default is Off: switching it off is back to the default.
			view = data({
				integrations: [
					server({
						access: 'read_write',
						source: 'grant',
						default_access: 'none',
						server_attached: true,
					}),
				],
			})
			render(<AgentAccessSection agent={agent} />)
			await userEvent
				.setup()
				.click(screen.getByRole('switch', { name: 'Docs search for this agent' }))
			expect(removeGrant).toHaveBeenCalledWith('agent-1')
		})
	})
})

describe('AgentAccessSection action groups', () => {
	const linkedin = (over: Partial<AgentAccessView['integrations'][number]> = {}) => ({
		integration_id: 'int-li',
		provider: 'linkedin-unipile',
		name: 'LinkedIn',
		access: 'read' as const,
		source: 'grant' as const,
		default_access: 'read' as const,
		server_attached: true,
		created_by: 'human-1',
		kind: 'integration' as const,
		gated: false,
		groups: [
			{
				key: 'posts',
				label: 'Posts',
				draft: true,
				level: 'read_write' as const,
				source: 'group' as const,
			},
			{
				key: 'messages',
				label: 'Messages',
				draft: true,
				level: 'read' as const,
				source: 'integration' as const,
			},
		],
		...over,
	})

	it('says which groups differ from the level, next to the level', () => {
		view = data({ integrations: [linkedin()] })
		render(<AgentAccessSection agent={agent} />)
		expect(screen.getByText('Posts: Full access')).toBeInTheDocument()
	})

	it('sets messages to Draft and keeps the posts level it already had', async () => {
		view = data({ integrations: [linkedin()] })
		render(<AgentAccessSection agent={agent} />)
		const user = userEvent.setup()
		await user.click(screen.getByRole('button', { name: /Per action/ }))
		await user.click(screen.getByRole('combobox', { name: 'Messages for this agent' }))
		await user.click(await screen.findByRole('option', { name: 'Draft' }))
		expect(setGrant).toHaveBeenCalledWith({
			actorId: 'agent-1',
			access: 'read',
			groupLevels: { posts: 'read_write', messages: 'draft' },
		})
	})

	it('shows no per-action line on an agent with no access', () => {
		view = data({ integrations: [linkedin({ access: 'none' })] })
		render(<AgentAccessSection agent={agent} />)
		expect(screen.queryByText('Per action')).toBeNull()
	})
})

describe('Built-in tools', () => {
	const withOff = (off: string[]) => ({ ...agent, builtin_tools_off: off }) as ActorResponse

	it('shows web fetch, web search and the computer on for an agent with nothing switched off', () => {
		render(<AgentAccessSection agent={agent} />)
		for (const name of ['Web fetch', 'Web search', 'Computer']) {
			expect(screen.getByRole('switch', { name: `${name} for this agent` })).toBeChecked()
		}
	})

	it('shows the ones that are switched off', () => {
		render(<AgentAccessSection agent={withOff(['web_fetch'])} />)
		expect(screen.getByRole('switch', { name: 'Web fetch for this agent' })).not.toBeChecked()
		expect(screen.getByRole('switch', { name: 'Web search for this agent' })).toBeChecked()
	})

	it('switching one off saves the whole list with it added', async () => {
		render(<AgentAccessSection agent={withOff(['computer'])} />)
		await userEvent.setup().click(screen.getByRole('switch', { name: 'Web search for this agent' }))
		expect(updateActor).toHaveBeenCalledWith(
			{ id: 'agent-1', data: { builtin_tools_off: ['computer', 'web_search'] } },
			expect.any(Object),
		)
	})

	it('switching one back on saves the list without it', async () => {
		render(<AgentAccessSection agent={withOff(['web_fetch', 'computer'])} />)
		await userEvent.setup().click(screen.getByRole('switch', { name: 'Computer for this agent' }))
		expect(updateActor).toHaveBeenCalledWith(
			{ id: 'agent-1', data: { builtin_tools_off: ['web_fetch'] } },
			expect.any(Object),
		)
	})

	it("shows the server's one-sentence refusal", async () => {
		updateActor.mockImplementationOnce((_input, opts) =>
			opts.onError(
				new ApiError(400, 'Reviewer cannot have iCloud Read and a way to send at once.'),
			),
		)
		render(<AgentAccessSection agent={withOff(['web_fetch', 'web_search', 'computer'])} />)
		await userEvent.setup().click(screen.getByRole('switch', { name: 'Computer for this agent' }))
		expect(await screen.findByRole('alert')).toHaveTextContent(
			'Reviewer cannot have iCloud Read and a way to send at once.',
		)
	})

	it('says a running session keeps the old setting', () => {
		render(<AgentAccessSection agent={agent} />)
		expect(screen.getByText(/A session already running keeps the old setting/)).toBeInTheDocument()
	})
})
