import { ApiError } from '@/lib/api'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

const mockCreateFromResult = vi.fn()

vi.mock('@/lib/api', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@/lib/api')>()
	return {
		...actual,
		api: { invites: { createFromResult: (...args: unknown[]) => mockCreateFromResult(...args) } },
	}
})

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

vi.mock('@/hooks/use-can-write', () => ({ useCanWrite: () => true }))

import { SEND_TO_COLLEAGUE_WARNING, SendToColleague } from '@/components/foryou/send-to-colleague'

function renderIt() {
	render(<SendToColleague workspaceId="ws-1" workspaceName="Værksted" conversationId="chat-1" />, {
		wrapper: TestWrapper,
	})
}

const emailField = () => screen.getByLabelText('Their email address')
const sendButton = () => screen.getByRole('button', { name: 'Send this to a colleague' })

describe('SendToColleague', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it('says before sending that the colleague joins as a viewer and sees the whole workspace', () => {
		renderIt()
		expect(screen.getByTestId('send-to-colleague-warning')).toHaveTextContent(
			SEND_TO_COLLEAGUE_WARNING,
		)
		expect(SEND_TO_COLLEAGUE_WARNING).toMatch(/viewer/)
		expect(SEND_TO_COLLEAGUE_WARNING).toMatch(/whole workspace/)
		expect(mockCreateFromResult).not.toHaveBeenCalled()
	})

	it('keeps the button disabled until the address is valid, and flags a bad one', () => {
		renderIt()
		expect(sendButton()).toBeDisabled()
		fireEvent.change(emailField(), { target: { value: 'ada@example' } })
		fireEvent.blur(emailField())
		expect(screen.getByText('Enter a valid email address.')).toBeInTheDocument()
		expect(sendButton()).toBeDisabled()
		fireEvent.change(emailField(), { target: { value: 'ada@example.com' } })
		expect(sendButton()).toBeEnabled()
	})

	it('sends the address and the chat, with no role, and then says who was emailed', async () => {
		mockCreateFromResult.mockResolvedValue({
			status: 'pending',
			invite: { id: 'i-1', email: 'ada@example.com', role: 'viewer', expiresAt: '2027-01-01' },
		})
		renderIt()
		fireEvent.change(emailField(), { target: { value: ' ada@example.com ' } })
		fireEvent.click(sendButton())
		await waitFor(() => expect(screen.getByTestId('send-to-colleague-sent')).toBeInTheDocument())
		expect(mockCreateFromResult).toHaveBeenCalledWith({
			workspaceId: 'ws-1',
			email: 'ada@example.com',
			conversationId: 'chat-1',
		})
		expect(screen.getByTestId('send-to-colleague-sent')).toHaveTextContent('ada@example.com')
	})

	it('shows a plain message when that person is already a member', async () => {
		mockCreateFromResult.mockRejectedValue(new ApiError(409, 'conflict'))
		renderIt()
		fireEvent.change(emailField(), { target: { value: 'ada@example.com' } })
		fireEvent.click(sendButton())
		expect(await screen.findByRole('alert')).toHaveTextContent(
			'ada@example.com is already a member of this workspace.',
		)
		expect(screen.queryByTestId('send-to-colleague-sent')).not.toBeInTheDocument()
	})
})
