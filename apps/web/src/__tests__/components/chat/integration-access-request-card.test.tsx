import type { IntegrationResponse, MessageIntegrationAccessRequest } from '@/lib/api'
import { ApiError } from '@/lib/api'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildIntegrationResponse } from '../../factories'
import { TestWrapper } from '../../setup'

const mockAllow = vi.fn()
const mockDecline = vi.fn()
vi.mock('@/lib/api', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/api')>()),
	api: {
		integrations: {
			allowAccess: (...args: unknown[]) => mockAllow(...args),
			declineFromChat: (...args: unknown[]) => mockDecline(...args),
		},
	},
}))

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

const sendMutate = vi.fn()
let integrations: IntegrationResponse[] = []
let cardAnswer: 'declined' | 'done' | null = null
vi.mock('@/hooks/use-conversation', () => ({
	useConversation: () => ({ data: { participants: [] } }),
	useSendMessage: () => ({ mutate: sendMutate }),
	useCardAnswer: () => cardAnswer,
}))
vi.mock('@/hooks/use-integrations', () => ({ useIntegrations: () => ({ data: integrations }) }))
const continueMutate = vi.fn()
const inputMutate = vi.fn()
vi.mock('@/hooks/use-sessions', () => ({
	useContinueSession: () => ({ mutate: continueMutate }),
	useSendSessionInput: () => ({ mutate: inputMutate }),
}))

let role = 'member'
vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	// Keep the real WorkspaceContext: useCanWrite reads it directly.
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({ workspace: { role }, workspaceId: 'ws-1' }),
}))
let actor: { id: string; type: string } | null = { id: 'human-1', type: 'human' }
vi.mock('@/lib/auth', () => ({ getStoredActor: () => actor }))

import { IntegrationAccessRequestCard } from '@/components/chat/integration-access-request-card'

const SESSION_ID = '11111111-1111-1111-1111-111111111111'
const INTEGRATION_ID = '22222222-2222-2222-2222-222222222222'
const AGENT = 'agent-1'

const request: MessageIntegrationAccessRequest = {
	session_id: SESSION_ID,
	integration_id: INTEGRATION_ID,
	provider: 'slack',
	display_name: 'Slack',
	level: 'read_write',
	reason: 'To post the summary.',
}

function slack(over: Partial<IntegrationResponse> = {}) {
	return buildIntegrationResponse({
		id: INTEGRATION_ID,
		provider: 'slack',
		status: 'active',
		createdBy: 'human-1',
		defaultAgentAccess: 'none',
		agentGrants: [],
		...over,
	})
}

function renderCard(req: MessageIntegrationAccessRequest = request) {
	return render(
		<TestWrapper>
			<IntegrationAccessRequestCard
				workspaceId="ws-1"
				conversationId="conv-1"
				messageId={7}
				askingAgentId={AGENT}
				request={req}
			/>
		</TestWrapper>,
	)
}

beforeEach(() => {
	vi.clearAllMocks()
	integrations = [slack()]
	cardAnswer = null
	role = 'member'
	actor = { id: 'human-1', type: 'human' }
	mockAllow.mockResolvedValue({ actorId: AGENT, changed: true, relaunch: 'stopped' })
	mockDecline.mockResolvedValue({ actorId: AGENT })
})

describe('IntegrationAccessRequestCard', () => {
	it('names the integration, the level and the reason, with Allow and Not now', () => {
		renderCard()
		expect(screen.getByRole('heading', { name: 'Allow Slack for this agent' })).toBeInTheDocument()
		expect(screen.getByRole('radio', { name: /Full access/ })).toBeChecked()
		expect(screen.getByText(/To post the summary\./)).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()
		expect(screen.getByRole('button', { name: 'Not now' })).toBeEnabled()
	})

	it('puts the two buttons side by side and folds Integration and Lasts into the reason', () => {
		renderCard()
		const allow = screen.getByRole('button', { name: 'Allow' })
		const decline = screen.getByRole('button', { name: 'Not now' })
		expect(allow.parentElement).toBe(decline.parentElement)
		expect(allow.parentElement?.className).toContain('flex-row')
		expect(screen.queryByText('Integration')).not.toBeInTheDocument()
		expect(screen.queryByText('Lasts')).not.toBeInTheDocument()
		expect(screen.getByText(/Lasts until you remove it in Integrations/)).toBeInTheDocument()
	})

	it('lets the level be lowered to Read before Allow, and grants only that', async () => {
		const user = userEvent.setup()
		renderCard()
		await user.click(screen.getByRole('radio', { name: /^Read/ }))
		await user.click(screen.getByRole('button', { name: 'Allow' }))

		await waitFor(() =>
			expect(mockAllow).toHaveBeenCalledWith(INTEGRATION_ID, 'ws-1', SESSION_ID, 'read'),
		)
		const { content } = sendMutate.mock.calls[0][0] as { content: string }
		expect(content).toContain('allowed you Read access to Slack')
	})

	it('offers Draft between Read and Full access where the provider has it, with each line', async () => {
		const user = userEvent.setup()
		renderCard()
		expect(screen.getAllByRole('radio').map((r) => r.id.replace(/-\d+$/, ''))).toEqual([
			'ia-read',
			'ia-draft',
			'ia-read_write',
		])
		expect(screen.getByText('Prepares, a person approves it, then it goes out')).toBeInTheDocument()
		await user.click(screen.getByRole('radio', { name: /^Draft/ }))
		await user.click(screen.getByRole('button', { name: 'Allow' }))
		await waitFor(() =>
			expect(mockAllow).toHaveBeenCalledWith(INTEGRATION_ID, 'ws-1', SESSION_ID, 'draft'),
		)
	})

	it('offers no Draft where the provider has none', () => {
		renderCard({ ...request, provider: 'github' })
		expect(screen.queryByRole('radio', { name: /^Draft/ })).not.toBeInTheDocument()
		expect(screen.getAllByRole('radio')).toHaveLength(2)
	})

	it('offers no level choice when only read was asked for', () => {
		renderCard({ ...request, level: 'read' })
		expect(screen.queryByRole('radio')).not.toBeInTheDocument()
	})

	it('Allow: sets the access through the session, then tells the agent', async () => {
		const user = userEvent.setup()
		renderCard()
		await user.click(screen.getByRole('button', { name: 'Allow' }))

		await waitFor(() =>
			expect(mockAllow).toHaveBeenCalledWith(INTEGRATION_ID, 'ws-1', SESSION_ID, 'read_write'),
		)
		await waitFor(() => expect(sendMutate).toHaveBeenCalledTimes(1))
		const { content, metadata } = sendMutate.mock.calls[0][0] as {
			content: string
			metadata: { hidden_from_chat: boolean }
		}
		expect(content).toContain('allowed you Full access to Slack')
		expect(metadata.hidden_from_chat).toBe(true)
		expect(await screen.findByText(/It stays until you remove it/)).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Allow' })).not.toBeInTheDocument()
	})

	it('says the agent is still running, and sends no message, when it could not be stopped', async () => {
		mockAllow.mockResolvedValue({ actorId: AGENT, changed: true, relaunch: 'failed' })
		const user = userEvent.setup()
		renderCard()
		await user.click(screen.getByRole('button', { name: 'Allow' }))
		expect(await screen.findByText(/still running with its old access/)).toBeInTheDocument()
		expect(sendMutate).not.toHaveBeenCalled()
	})

	it('shows the server reason and keeps the buttons when allowing fails', async () => {
		mockAllow.mockRejectedValue(new ApiError(403, 'Only the person who connected it can allow it'))
		const user = userEvent.setup()
		renderCard()
		await user.click(screen.getByRole('button', { name: 'Allow' }))
		expect(await screen.findByText(/Couldn't allow: Only the person/)).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()
		expect(sendMutate).not.toHaveBeenCalled()
	})

	it('Not now: tells the agent, records the answer on the card, and never grants', async () => {
		const user = userEvent.setup()
		renderCard()
		await user.click(screen.getByRole('button', { name: 'Not now' }))
		await waitFor(() => expect(sendMutate).toHaveBeenCalledTimes(1))

		expect(mockAllow).not.toHaveBeenCalled()
		expect(mockDecline).toHaveBeenCalledWith(
			'22222222-2222-2222-2222-222222222222',
			'ws-1',
			SESSION_ID,
		)
		const call = sendMutate.mock.calls[0][0] as {
			content: string
			metadata: { card_answer: unknown }
		}
		expect(call.content).toContain("don't use Slack")
		expect(call.metadata.card_answer).toEqual({ message_id: 7, outcome: 'declined' })
		expect(await screen.findByText(/Declined/)).toBeInTheDocument()
	})

	it('Not now: still tells the agent and closes the card when the audit call fails', async () => {
		mockDecline.mockRejectedValue(new Error('boom'))
		const user = userEvent.setup()
		renderCard()
		await user.click(screen.getByRole('button', { name: 'Not now' }))

		await waitFor(() => expect(sendMutate).toHaveBeenCalledTimes(1))
		expect(
			(sendMutate.mock.calls[0][0] as { metadata: { card_answer: unknown } }).metadata.card_answer,
		).toEqual({ message_id: 7, outcome: 'declined' })
		expect(await screen.findByText(/Declined/)).toBeInTheDocument()
	})

	it('reads as allowed after a reload, from the grant or the default', () => {
		integrations = [slack({ agentGrants: [{ actorId: AGENT, access: 'read_write' }] })]
		const first = renderCard()
		expect(screen.getByText(/It stays until you remove it/)).toBeInTheDocument()
		first.unmount()

		integrations = [slack({ defaultAgentAccess: 'read_write' })]
		renderCard()
		expect(screen.getByText(/It stays until you remove it/)).toBeInTheDocument()
	})

	it('does not read a lower level, or an explicit No access entry, as allowed', () => {
		integrations = [slack({ agentGrants: [{ actorId: AGENT, access: 'read' }] })]
		const first = renderCard()
		expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()
		first.unmount()

		// The agent's own entry beats a more open default.
		integrations = [
			slack({
				defaultAgentAccess: 'read_write',
				agentGrants: [{ actorId: AGENT, access: 'none' }],
			}),
		]
		renderCard()
		expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()
	})

	it('reads as gone when the integration was disconnected', () => {
		integrations = [slack({ status: 'revoked' })]
		renderCard()
		expect(screen.getByText(/no longer connected/)).toBeInTheDocument()
	})

	it('only lets the person who connected it, or an admin, allow', () => {
		integrations = [slack({ createdBy: 'someone-else' })]
		const first = renderCard()
		// Not a form with a disabled button: a line saying who can, and an action.
		expect(screen.queryByRole('button', { name: 'Allow' })).not.toBeInTheDocument()
		expect(
			screen.getByText(/Only the person who connected this or a workspace admin/),
		).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Ask an admin' })).toBeEnabled()
		first.unmount()

		role = 'admin'
		renderCard()
		expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()
	})

	it('for a helper: Allow restarts it through its own session, and Not now goes to its input', async () => {
		const helperRequest = { ...request, reply_to_session: true }
		const user = userEvent.setup()
		const first = renderCard(helperRequest)
		await user.click(screen.getByRole('button', { name: 'Allow' }))
		await waitFor(() => expect(continueMutate).toHaveBeenCalledTimes(1))
		expect(sendMutate).not.toHaveBeenCalled()
		expect(continueMutate.mock.calls[0]?.[0]).toMatchObject({ id: SESSION_ID })
		first.unmount()

		renderCard(helperRequest)
		await user.click(screen.getByRole('button', { name: 'Not now' }))
		await waitFor(() => expect(inputMutate).toHaveBeenCalledTimes(1))
		expect(sendMutate).not.toHaveBeenCalled()
		expect(inputMutate.mock.calls[0]?.[0]).toMatchObject({
			id: SESSION_ID,
			card_answer: { message_id: 7, outcome: 'declined' },
		})
	})

	it('for a helper that was not stopped (it already had the access): writes into it', async () => {
		mockAllow.mockResolvedValue({ actorId: AGENT, changed: false, relaunch: 'stopped' })
		const user = userEvent.setup()
		renderCard({ ...request, reply_to_session: true })
		await user.click(screen.getByRole('button', { name: 'Allow' }))
		await waitFor(() => expect(inputMutate).toHaveBeenCalledTimes(1))
		expect(continueMutate).not.toHaveBeenCalled()
	})

	describe('Allow in this chat', () => {
		const lifted: MessageIntegrationAccessRequest = {
			...request,
			provider: 'google-calendar',
			display_name: 'Google Calendar',
			chat_lift: { hours: 8, text: 'Lets this agent change your calendar.', tool: 'create_event' },
		}

		it('shows the fixed text, the tool and the agent’s words apart, with the chat button first', () => {
			renderCard(lifted)
			expect(screen.getByText(/Lets this agent change your calendar\./)).toBeInTheDocument()
			expect(screen.getByText('create_event')).toBeInTheDocument()
			expect(screen.getByText('The agent says')).toBeInTheDocument()
			expect(screen.getByText('To post the summary.')).toBeInTheDocument()
			const names = screen.getAllByRole('button').map((b) => b.textContent)
			expect(names).toEqual(['Allow in this chat for 8 hours', 'Always allow', 'Not now'])
		})

		it('allows for this chat only, tells the agent, and reads as answered after a reload', async () => {
			const user = userEvent.setup()
			const { unmount } = renderCard(lifted)
			await user.click(screen.getByRole('button', { name: 'Allow in this chat for 8 hours' }))

			await waitFor(() =>
				expect(mockAllow).toHaveBeenCalledWith(
					INTEGRATION_ID,
					'ws-1',
					SESSION_ID,
					'read_write',
					'chat',
				),
			)
			const { content, metadata } = sendMutate.mock.calls[0][0] as {
				content: string
				metadata: { card_answer: { message_id: number; outcome: string } }
			}
			expect(content).toContain('for the next 8 hours, in this chat only')
			expect(metadata.card_answer).toEqual({ message_id: 7, outcome: 'done' })
			expect(await screen.findByText(/in this chat for\s+8 hours\./)).toBeInTheDocument()

			unmount()
			cardAnswer = 'done'
			renderCard(lifted)
			expect(screen.getByText(/in this chat for\s+8 hours\./)).toBeInTheDocument()
			expect(screen.queryByRole('button', { name: 'Always allow' })).not.toBeInTheDocument()
		})

		it('Always allow still sets the standing level', async () => {
			const user = userEvent.setup()
			renderCard(lifted)
			await user.click(screen.getByRole('button', { name: 'Always allow' }))
			await waitFor(() =>
				expect(mockAllow).toHaveBeenCalledWith(INTEGRATION_ID, 'ws-1', SESSION_ID, 'read_write'),
			)
		})

		it('offers no chat button once the level is lowered to Read, or when the server sent no offer', async () => {
			const user = userEvent.setup()
			renderCard(lifted)
			await user.click(screen.getByRole('radio', { name: /^Read/ }))
			expect(
				screen.queryByRole('button', { name: 'Allow in this chat for 8 hours' }),
			).not.toBeInTheDocument()
			expect(screen.getByRole('button', { name: 'Always allow' })).toBeEnabled()
		})

		it('has no chat button on a card without chat_lift', () => {
			renderCard()
			expect(
				screen.queryByRole('button', { name: 'Allow in this chat for 8 hours' }),
			).not.toBeInTheDocument()
			expect(screen.queryByText('The agent says')).not.toBeInTheDocument()
		})
	})
})
