import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockPending = vi.fn()
const mockCompleteSocial = vi.fn()
const mockObjectsCreate = vi.fn()
const mockUsage = vi.fn()

vi.mock('@/hooks/use-auth', () => ({
	useAuth: () => ({ completeSocial: (...a: unknown[]) => mockCompleteSocial(...a) }),
}))

vi.mock('@/lib/api', () => ({
	api: {
		auth: { socialPending: () => mockPending() },
		objects: { create: (...a: unknown[]) => mockObjectsCreate(...a) },
		billing: { usage: (...a: unknown[]) => mockUsage(...a) },
		conversations: { list: async () => ({ conversations: [{ id: 'chat-1' }] }) },
	},
}))

vi.mock('@/lib/analytics', () => ({ trackEvent: vi.fn() }))
vi.mock('@/lib/posthog', () => ({
	identifyForWorkspace: vi.fn(),
	utmSourceProps: () => ({}),
}))

vi.mock('@tanstack/react-router', () => ({
	createFileRoute: () => (options: Record<string, unknown>) => options,
}))

import { Route } from '@/routes/auth.complete'

const Page = (Route as unknown as { component: React.FC }).component

describe('AuthCompletePage', () => {
	const original = window.location
	const assign = vi.fn()

	beforeEach(() => {
		vi.clearAllMocks()
		Object.defineProperty(window, 'location', {
			configurable: true,
			value: { ...original, assign },
		})
	})
	afterEach(() => {
		Object.defineProperty(window, 'location', { configurable: true, value: original })
	})

	it('signs a returning person in without showing a form', async () => {
		mockPending.mockResolvedValue({ kind: 'login', provider: 'google', redirect: '/somewhere' })
		mockCompleteSocial.mockResolvedValue({ id: 'a1' })
		render(<Page />)
		await waitFor(() => expect(mockCompleteSocial).toHaveBeenCalledWith({}))
		await waitFor(() => expect(assign).toHaveBeenCalledWith('/somewhere'))
		expect(screen.queryByLabelText('Organization')).not.toBeInTheDocument()
	})

	it('sends a returning person home when there is no page to go back to', async () => {
		mockPending.mockResolvedValue({ kind: 'login', provider: 'google' })
		mockCompleteSocial.mockResolvedValue({ id: 'a1' })
		render(<Page />)
		await waitFor(() => expect(assign).toHaveBeenCalledWith('/'))
	})

	it('sends the person back to login with a reason when the sign-in has expired', async () => {
		mockPending.mockRejectedValue(new Error('404'))
		render(<Page />)
		await waitFor(() => expect(assign).toHaveBeenCalledWith('/login?social_error=expired'))
	})

	it('sends the person back to login with a reason when finishing fails', async () => {
		mockPending.mockResolvedValue({ kind: 'login', provider: 'google' })
		mockCompleteSocial.mockRejectedValue(new Error('boom'))
		render(<Page />)
		await waitFor(() => expect(assign).toHaveBeenCalledWith('/login?social_error=failed'))
	})

	it('asks a first-time person for organization and role, and wants both', async () => {
		mockPending.mockResolvedValue({ kind: 'signup', provider: 'google', name: 'New Person' })
		render(<Page />)
		expect(await screen.findByText('Welcome, New Person')).toBeInTheDocument()
		await userEvent.click(screen.getByRole('button', { name: 'Create workspace' }))
		expect(screen.getByText('Organization is required')).toBeInTheDocument()
		await userEvent.type(screen.getByLabelText('Organization'), 'Acme')
		await userEvent.click(screen.getByRole('button', { name: 'Create workspace' }))
		expect(screen.getByText('Role is required')).toBeInTheDocument()
		expect(mockCompleteSocial).not.toHaveBeenCalled()
	})

	it('creates the account with the answers and lands in the new workspace', async () => {
		mockPending.mockResolvedValue({ kind: 'signup', provider: 'google', name: 'New Person' })
		mockCompleteSocial.mockResolvedValue({
			id: 'a1',
			name: 'New Person',
			email: 'new@example.com',
			workspace_id: 'ws-1',
		})
		mockObjectsCreate.mockResolvedValue({})
		mockUsage.mockResolvedValue({ trial_state: 'awaiting_card' })
		render(<Page />)
		await userEvent.type(await screen.findByLabelText('Organization'), 'Acme')
		await userEvent.type(screen.getByLabelText('Role'), 'CTO')
		await userEvent.click(screen.getByRole('button', { name: 'Create workspace' }))
		await waitFor(() =>
			expect(mockCompleteSocial).toHaveBeenCalledWith({
				organization: 'Acme',
				role: 'CTO',
				card_step: true,
			}),
		)
		await waitFor(() => expect(mockObjectsCreate).toHaveBeenCalled())
		await waitFor(() => expect(assign).toHaveBeenCalledWith('/start-trial/ws-1'))
	})

	it('shows the server message when the account cannot be made', async () => {
		mockPending.mockResolvedValue({ kind: 'signup', provider: 'google', name: 'New Person' })
		mockCompleteSocial.mockRejectedValue(new Error('An account with this email already exists.'))
		render(<Page />)
		await userEvent.type(await screen.findByLabelText('Organization'), 'Acme')
		await userEvent.type(screen.getByLabelText('Role'), 'CTO')
		await userEvent.click(screen.getByRole('button', { name: 'Create workspace' }))
		expect(
			await screen.findByText('An account with this email already exists.'),
		).toBeInTheDocument()
	})
})
