import {
	AgentAccess,
	accessChipLabel,
	accessOrderFor,
	startingAccess,
	summarizeAgentAccess,
} from '@/components/integrations/agent-access'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildIntegrationResponse } from '../../factories'

const AGENTS = [
	{ id: 'agent-1', name: 'Infra & DevOps', type: 'agent' },
	{ id: 'agent-2', name: 'Code Reviewer', type: 'agent' },
	{ id: 'agent-3', name: 'Writer', type: 'agent' },
	{ id: 'human-1', name: 'Magnus', type: 'human' },
]

vi.mock('@/hooks/use-actors', () => ({ useActors: () => ({ data: AGENTS }) }))

const setGrant = vi.fn()
const removeGrant = vi.fn()
const setDefault = vi.fn()
const removeChatGrant = vi.fn()
vi.mock('@/hooks/use-integrations', () => ({
	useSetAgentGrant: () => ({ mutate: setGrant, isPending: false }),
	useRemoveAgentGrant: () => ({ mutate: removeGrant, isPending: false }),
	useSetDefaultAgentAccess: () => ({ mutate: setDefault, isPending: false }),
	useRemoveChatGrant: () => ({ mutate: removeChatGrant, isPending: false }),
}))

const mockRole = vi.fn(() => 'member')
vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	// Keep the real WorkspaceContext: useCanWrite reads it directly.
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({ workspace: { role: mockRole() }, workspaceId: 'ws-1' }),
}))

const mockActor = vi.fn<() => { id: string; type: string } | null>(() => ({
	id: 'human-1',
	type: 'human',
}))
vi.mock('@/lib/auth', () => ({ getStoredActor: () => mockActor() }))

beforeEach(() => {
	vi.clearAllMocks()
	setGrant.mockReset()
	removeGrant.mockReset()
	mockRole.mockReturnValue('member')
	mockActor.mockReturnValue({ id: 'human-1', type: 'human' })
})

function renderOpen(over: Parameters<typeof buildIntegrationResponse>[0] = {}) {
	const integration = buildIntegrationResponse({
		id: 'int-1',
		createdBy: 'human-1',
		defaultAgentAccess: 'read',
		agentGrants: [],
		...over,
	})
	const user = userEvent.setup()
	render(<AgentAccess integration={integration} workspaceId="ws-1" />)
	return { user, open: () => user.click(screen.getByRole('button', { name: /Agent access/ })) }
}

describe('summarizeAgentAccess', () => {
	it('says all agents can read when nobody has an override', () => {
		expect(summarizeAgentAccess('read', [])).toBe('All agents can read')
	})

	it('counts the agents that have Full access', () => {
		expect(summarizeAgentAccess('read', [{ access: 'read_write' }])).toBe(
			'All agents can read · 1 has Full access',
		)
		expect(summarizeAgentAccess('read', [{ access: 'read_write' }, { access: 'read_write' }])).toBe(
			'All agents can read · 2 have Full access',
		)
	})

	it('does not count a read-only override as a writer', () => {
		expect(summarizeAgentAccess('read', [{ access: 'read' }])).toBe('All agents can read')
	})

	it('describes a restricted integration by how many agents have access', () => {
		expect(summarizeAgentAccess('none', [])).toBe('No agents have access')
		expect(summarizeAgentAccess('none', [{ access: 'read' }])).toBe('1 agent has access')
		expect(summarizeAgentAccess('none', [{ access: 'read' }, { access: 'read_write' }])).toBe(
			'2 agents have access',
		)
	})

	it('says how many agents were taken off an integration the rest can read', () => {
		expect(summarizeAgentAccess('read', [{ access: 'none' }])).toBe(
			'All agents can read · 1 has no access',
		)
		expect(
			summarizeAgentAccess('read', [
				{ access: 'none' },
				{ access: 'none' },
				{ access: 'read_write' },
			]),
		).toBe('All agents can read · 1 has Full access · 2 have no access')
	})

	it('does not count a No access entry as having access when the default is none', () => {
		expect(summarizeAgentAccess('none', [{ access: 'none' }])).toBe('No agents have access')
	})

	it('says all agents have Full access, and counts the ones held back', () => {
		expect(summarizeAgentAccess('read_write', [])).toBe('All agents have Full access')
		expect(summarizeAgentAccess('read_write', [{ access: 'read_write' }])).toBe(
			'All agents have Full access',
		)
		expect(
			summarizeAgentAccess('read_write', [
				{ access: 'read' },
				{ access: 'none' },
				{ access: 'none' },
			]),
		).toBe('All agents have Full access · 1 can only read · 2 have no access')
	})
})

describe('startingAccess', () => {
	it('starts a new agent one step above the default', () => {
		expect(startingAccess('read')).toBe('read_write')
		expect(startingAccess('none')).toBe('read')
		// Everyone already writes: an entry of its own can only hold the agent back.
		expect(startingAccess('read_write')).toBe('read')
	})
})

describe('access levels offered', () => {
	it('offers Read, Full access and No access where the provider has nothing to draft', () => {
		expect(accessOrderFor('github')).toEqual(['read', 'read_write', 'none'])
		expect(accessOrderFor(undefined)).toEqual(['read', 'read_write', 'none'])
	})

	it('offers Draft between Read and Full access on Gmail, Resend, LinkedIn, Slack, Numina and Dinero', () => {
		for (const provider of ['gmail', 'resend', 'linkedin-unipile', 'slack', 'numina', 'dinero']) {
			expect(accessOrderFor(provider)).toEqual(['read', 'draft', 'read_write', 'none'])
		}
	})

	it('keeps a saved Draft in the list even on a provider that has none', () => {
		expect(accessOrderFor('github', 'draft')).toContain('draft')
	})
})

describe('AgentAccess', () => {
	it('is collapsed to one summary line until opened', async () => {
		const { open } = renderOpen({
			agentGrants: [{ actorId: 'agent-1', access: 'read_write' }],
		})
		expect(screen.getByText('All agents can read · 1 has Full access')).toBeInTheDocument()
		expect(screen.queryByText('All other agents')).not.toBeInTheDocument()
		await open()
		expect(screen.getByText('All other agents')).toBeInTheDocument()
		expect(screen.getByText('Infra & DevOps')).toBeInTheDocument()
	})

	it('lists only agents with an override, never people or the rest', async () => {
		const { open } = renderOpen({
			agentGrants: [
				{ actorId: 'agent-1', access: 'read_write' },
				{ actorId: 'human-1', access: 'read' },
			],
		})
		await open()
		expect(screen.getByText('Infra & DevOps')).toBeInTheDocument()
		expect(screen.queryByText('Code Reviewer')).not.toBeInTheDocument()
		expect(screen.queryByText('Magnus')).not.toBeInTheDocument()
	})

	it('has no remove button: an agent set to what everyone else gets drops out of the list', async () => {
		const { open, user } = renderOpen({
			agentGrants: [{ actorId: 'agent-1', access: 'read_write' }],
		})
		await open()
		expect(screen.queryByRole('button', { name: 'Remove Infra & DevOps' })).not.toBeInTheDocument()
		await user.click(screen.getByRole('combobox', { name: 'Access for Infra & DevOps' }))
		await user.click(await screen.findByRole('option', { name: 'Read' }))
		expect(removeGrant).toHaveBeenCalledWith('agent-1', expect.anything())
		expect(setGrant).not.toHaveBeenCalled()
	})

	it('moves focus to the Agent access toggle when an agent row drops out', async () => {
		// The request resolves after the select has closed and handed focus back to its trigger.
		removeGrant.mockImplementation((_id, opts) => {
			setTimeout(() => opts.onSuccess(), 0)
		})
		const { open, user } = renderOpen({
			agentGrants: [{ actorId: 'agent-1', access: 'read_write' }],
		})
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Access for Infra & DevOps' }))
		await user.click(await screen.findByRole('option', { name: 'Read' }))
		await waitFor(() => expect(screen.getByRole('button', { name: /Agent access/ })).toHaveFocus())
	})

	it('leaves focus alone when the person has already moved outside the panel', async () => {
		let succeed = () => {}
		removeGrant.mockImplementation((_id, opts) => {
			succeed = opts.onSuccess
		})
		const outside = document.createElement('button')
		document.body.appendChild(outside)
		const { open, user } = renderOpen({
			agentGrants: [{ actorId: 'agent-1', access: 'read_write' }],
		})
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Access for Infra & DevOps' }))
		await user.click(await screen.findByRole('option', { name: 'Read' }))
		outside.focus()
		succeed()
		await new Promise((resolve) => requestAnimationFrame(resolve))
		expect(outside).toHaveFocus()
		outside.remove()
	})

	it('changes an override and the default', async () => {
		const { open, user } = renderOpen({
			agentGrants: [{ actorId: 'agent-1', access: 'read_write' }],
		})
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Access for Infra & DevOps' }))
		await user.click(await screen.findByRole('option', { name: 'No access' }))
		expect(setGrant).toHaveBeenCalledWith({ actorId: 'agent-1', access: 'none' })

		await user.click(screen.getByRole('combobox', { name: 'Access for all other agents' }))
		await user.click(await screen.findByRole('option', { name: 'No access' }))
		expect(setDefault).toHaveBeenCalledWith('none')
	})

	it('lets the default for all other agents be Full access', async () => {
		const { open, user } = renderOpen()
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Access for all other agents' }))
		await user.click(await screen.findByRole('option', { name: 'Full access' }))
		expect(setDefault).toHaveBeenCalledWith('read_write')
	})

	it('offers Full access as the default for Gmail too', async () => {
		const { open, user } = renderOpen({ provider: 'gmail' })
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Access for all other agents' }))
		await user.click(await screen.findByRole('option', { name: 'Full access' }))
		expect(setDefault).toHaveBeenCalledWith('read_write')
	})

	it('offers Draft as a level on Dinero, with a line on what each level does', async () => {
		const { open, user } = renderOpen({ provider: 'dinero' })
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Access for all other agents' }))
		const options = await screen.findAllByRole('option')
		expect(options.map((o) => o.textContent)).toEqual([
			'ReadRead tools only; write tools are refused',
			'DraftPrepares, a person checks it in the product',
			'Full accessAlso books vouchers and deletes. A booked voucher is only reversed by a counter-posting',
			'No accessNo tools',
		])
		await user.click(screen.getByRole('option', { name: 'Draft' }))
		expect(setDefault).toHaveBeenCalledWith('draft')
	})

	it('does not offer Draft where the provider has nothing to prepare', async () => {
		const { open, user } = renderOpen({ provider: 'github' })
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Access for all other agents' }))
		expect(screen.queryByRole('option', { name: 'Draft' })).not.toBeInTheDocument()
	})

	it('says on Resend that Full access sends from the agent’s own address', async () => {
		const { open, user } = renderOpen({ provider: 'resend' })
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Access for all other agents' }))
		expect(await screen.findByText(/sends from the agent’s own address/)).toBeInTheDocument()
	})

	it('adds an agent that has no override, starting at Full access when the default is read', async () => {
		const { open, user } = renderOpen({
			agentGrants: [{ actorId: 'agent-1', access: 'read_write' }],
		})
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Add an agent' }))
		// The agent that already has an entry is not offered again.
		expect(screen.queryByRole('option', { name: 'Infra & DevOps' })).not.toBeInTheDocument()
		await user.click(await screen.findByRole('option', { name: 'Code Reviewer' }))
		expect(setGrant).toHaveBeenCalledWith(
			{ actorId: 'agent-2', access: 'read_write' },
			// Two agents are still addable, so the picker stays and nothing needs focus.
			{ onSuccess: undefined },
		)
	})

	it('moves focus to the toggle when adding the last addable agent removes the picker', async () => {
		setGrant.mockImplementation((_v, opts) => {
			setTimeout(() => opts?.onSuccess?.(), 0)
		})
		const { open, user } = renderOpen({
			agentGrants: [
				{ actorId: 'agent-1', access: 'read_write' },
				{ actorId: 'agent-2', access: 'read_write' },
			],
		})
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Add an agent' }))
		await user.click(await screen.findByRole('option', { name: 'Writer' }))
		await waitFor(() => expect(screen.getByRole('button', { name: /Agent access/ })).toHaveFocus())
	})

	it('adds an agent at read when the default is no access', async () => {
		const { open, user } = renderOpen({ defaultAgentAccess: 'none' })
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Add an agent' }))
		await user.click(await screen.findByRole('option', { name: 'Writer' }))
		expect(setGrant).toHaveBeenCalledWith(
			{ actorId: 'agent-3', access: 'read' },
			{ onSuccess: undefined },
		)
	})

	it('is read-only for a member who did not connect it', async () => {
		const { open } = renderOpen({
			createdBy: 'someone-else',
			agentGrants: [{ actorId: 'agent-1', access: 'read_write' }],
		})
		await open()
		expect(screen.getByRole('combobox', { name: 'Access for all other agents' })).toBeDisabled()
		expect(screen.getByRole('combobox', { name: 'Access for Infra & DevOps' })).toBeDisabled()
		expect(screen.queryByRole('combobox', { name: 'Add an agent' })).not.toBeInTheDocument()
		expect(screen.getByText(/Only the person who connected this/)).toBeInTheDocument()
	})

	it('lets a workspace admin edit an integration someone else connected', async () => {
		mockRole.mockReturnValue('admin')
		const { open } = renderOpen({ createdBy: 'someone-else' })
		await open()
		expect(screen.getByRole('combobox', { name: 'Access for all other agents' })).toBeEnabled()
	})

	it('does not let an agent edit', async () => {
		mockActor.mockReturnValue({ id: 'agent-1', type: 'agent' })
		const { open } = renderOpen({ createdBy: 'agent-1' })
		await open()
		expect(screen.getByRole('combobox', { name: 'Access for all other agents' })).toBeDisabled()
	})
})

describe('AgentAccess chat grants', () => {
	const chatGrants = [
		{ id: 'grant-1', actorId: 'agent-3', conversationId: 'conv-1', expiresAt: null },
	]

	it('lists a chat-only grant by agent name and removes it', async () => {
		mockRole.mockReturnValue('admin')
		const { user, open } = renderOpen({ chatGrants })
		await open()

		expect(screen.getByText('Allowed in a chat')).toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'Remove chat access for Writer' }))
		expect(removeChatGrant).toHaveBeenCalledWith('grant-1')
	})

	it('shows when a timed grant expires, and nothing for one without an expiry', async () => {
		const { open } = renderOpen({
			chatGrants: [
				{ ...chatGrants[0], expiresAt: '2026-11-12T10:30:00.000Z' },
				{ id: 'grant-2', actorId: 'agent-1', conversationId: 'conv-2', expiresAt: null },
			],
		})
		await open()

		expect(screen.getByText(/Only in one chat · expires/)).toBeInTheDocument()
		expect(screen.getAllByText('Only in one chat')).toHaveLength(1)
	})

	it('does not offer Remove to a member who did not connect it', async () => {
		mockActor.mockReturnValue({ id: 'human-2', type: 'human' })
		const { open } = renderOpen({ chatGrants })
		await open()

		expect(screen.getByRole('button', { name: 'Remove chat access for Writer' })).toBeDisabled()
	})

	it('shows no chat list when there are no chat grants', async () => {
		const { open } = renderOpen()
		await open()
		expect(screen.queryByText('Allowed in a chat')).not.toBeInTheDocument()
	})
})

const LINKEDIN_GROUPS = [
	{ key: 'posts', label: 'Posts', draft: true },
	{ key: 'messages', label: 'Messages', draft: true },
	{ key: 'withdraw_delete', label: 'Withdraw and delete', draft: false },
]

describe('AgentAccess action groups', () => {
	const renderLinkedIn = (over: Parameters<typeof buildIntegrationResponse>[0] = {}) =>
		renderOpen({
			provider: 'linkedin-unipile',
			actionGroups: LINKEDIN_GROUPS,
			agentGrants: [{ actorId: 'agent-1', access: 'read' }],
			...over,
		})

	it('shows no per-action line on an integration without groups', async () => {
		const { open } = renderOpen({ agentGrants: [{ actorId: 'agent-1', access: 'read_write' }] })
		await open()
		expect(screen.queryByText('Per action')).not.toBeInTheDocument()
	})

	it('says under an agent which groups differ from its level, and under the default when none do', async () => {
		const { open } = renderLinkedIn({
			agentGrants: [
				{
					actorId: 'agent-1',
					access: 'read',
					groupLevels: { posts: 'read_write', messages: 'draft' },
				},
			],
		})
		await open()
		expect(screen.getByText('Posts: Full access · Messages: Draft')).toBeInTheDocument()
		expect(screen.getByText('Same as Read')).toBeInTheDocument()
	})

	it('sets LinkedIn posts to Full and messages to Draft for one agent', async () => {
		const { open, user } = renderLinkedIn()
		await open()
		await user.click(screen.getAllByRole('button', { name: /Per action/ })[1] as HTMLElement)
		await user.click(screen.getByRole('combobox', { name: 'Posts for Infra & DevOps' }))
		await user.click(await screen.findByRole('option', { name: 'Full access' }))
		expect(setGrant).toHaveBeenLastCalledWith({
			actorId: 'agent-1',
			access: 'read',
			groupLevels: { posts: 'read_write' },
		})
	})

	it('offers Draft on posts and not on withdraw and delete, each with its effect', async () => {
		const { open, user } = renderLinkedIn()
		await open()
		await user.click(screen.getAllByRole('button', { name: /Per action/ })[1] as HTMLElement)
		await user.click(
			screen.getByRole('combobox', { name: 'Withdraw and delete for Infra & DevOps' }),
		)
		const options = await screen.findAllByRole('option')
		expect(options.map((o) => o.textContent)).toEqual([
			'Same as aboveFollows Read',
			'ReadLooks only. These actions are refused',
			'Full accessDoes it directly, with no approval',
		])
	})

	it('puts a group back to the integration level and drops the groups when none is left', async () => {
		const { open, user } = renderLinkedIn({
			agentGrants: [{ actorId: 'agent-1', access: 'read', groupLevels: { posts: 'read_write' } }],
		})
		await open()
		await user.click(screen.getAllByRole('button', { name: /Per action/ })[1] as HTMLElement)
		await user.click(screen.getByRole('combobox', { name: 'Posts for Infra & DevOps' }))
		await user.click(await screen.findByRole('option', { name: 'Same as above' }))
		// Back at the default level with nothing of its own: the entry goes.
		expect(removeGrant).toHaveBeenCalledWith('agent-1', expect.anything())
	})

	it('keeps an entry that matches the default while it has groups of its own', async () => {
		const { open, user } = renderLinkedIn({
			agentGrants: [{ actorId: 'agent-1', access: 'draft', groupLevels: { posts: 'read_write' } }],
		})
		await open()
		await user.click(screen.getByRole('combobox', { name: 'Access for Infra & DevOps' }))
		await user.click(await screen.findByRole('option', { name: 'Read' }))
		expect(removeGrant).not.toHaveBeenCalled()
		expect(setGrant).toHaveBeenCalledWith({ actorId: 'agent-1', access: 'read' })
	})

	it('sets groups for all other agents on the default', async () => {
		const { open, user } = renderLinkedIn()
		await open()
		await user.click(screen.getAllByRole('button', { name: /Per action/ })[0] as HTMLElement)
		await user.click(screen.getByRole('combobox', { name: 'Messages for all other agents' }))
		await user.click(await screen.findByRole('option', { name: 'Draft' }))
		expect(setDefault).toHaveBeenCalledWith({ access: 'read', groupLevels: { messages: 'draft' } })
	})

	it('counts an agent with groups of its own as an exception even at the default level', () => {
		expect(
			accessChipLabel('read', [{ access: 'read', groupLevels: { posts: 'read_write' } }]),
		).toBe('Read · 1 exception')
	})
})
