import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

const mockLogin = vi.fn()
const mockLoginWithPasskey = vi.fn()
const passkeys = vi.hoisted(() => ({ on: false }))
// What `Route.useSearch()` returns: the page's validated query string.
let mockSearch: { redirect?: string } = {}

vi.mock('@/hooks/use-auth', () => ({
	useAuth: () => ({ login: mockLogin, loginWithPasskey: mockLoginWithPasskey }),
}))

vi.mock('@/hooks/use-auth-methods', () => ({ useAuthMethods: () => ({ link: false }) }))

vi.mock('@/hooks/use-passkeys', () => ({ usePasskeysAvailable: () => passkeys.on }))

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../mocks/router')
	return {
		...mockTanStackRouter(),
		createFileRoute: () => (options: Record<string, unknown>) => ({
			...options,
			useSearch: () => mockSearch,
		}),
	}
})

import { Route } from '@/routes/login'

const LoginPage = (Route as unknown as { component: React.FC }).component

describe('LoginPage', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockSearch = {}
		passkeys.on = false
	})

	it('hides Sign in with a passkey while passkeys are off', () => {
		render(<LoginPage />)
		expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).not.toBeInTheDocument()
	})

	it('signs in with a passkey, following the return path', async () => {
		passkeys.on = true
		mockSearch = { redirect: '/oauth/authorize?x=1' }
		mockLoginWithPasskey.mockResolvedValue({})
		const user = userEvent.setup()
		render(<LoginPage />)
		await user.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
		expect(mockLoginWithPasskey).toHaveBeenCalledWith('/oauth/authorize?x=1')
	})

	it('shows the error when the passkey is not accepted, and stays quiet on cancel', async () => {
		passkeys.on = true
		const user = userEvent.setup()
		mockLoginWithPasskey.mockRejectedValueOnce(new Error('Passkey not accepted'))
		render(<LoginPage />)
		await user.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
		expect(await screen.findByText('Passkey not accepted')).toBeInTheDocument()
		mockLoginWithPasskey.mockRejectedValueOnce(
			Object.assign(new Error('The operation was cancelled'), { name: 'NotAllowedError' }),
		)
		await user.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
		await waitFor(() => expect(screen.queryByText('The operation was cancelled')).toBeNull())
	})

	it('renders login form with email and password fields', () => {
		render(<LoginPage />)
		expect(screen.getByText('Welcome back')).toBeInTheDocument()
		expect(screen.getByPlaceholderText('you@example.com')).toBeInTheDocument()
		expect(screen.getByPlaceholderText('Your password')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
	})

	it('renders a Forgot password link', () => {
		render(<LoginPage />)
		expect(screen.getByText('Forgot password?')).toBeInTheDocument()
	})

	it('renders link to signup page', () => {
		render(<LoginPage />)
		expect(screen.getByText('Sign up')).toBeInTheDocument()
	})

	it('shows "Email is required" when submitting empty email', async () => {
		const user = userEvent.setup()
		render(<LoginPage />)
		await user.click(screen.getByRole('button', { name: 'Sign in' }))
		expect(screen.getByText('Email is required')).toBeInTheDocument()
		expect(mockLogin).not.toHaveBeenCalled()
	})

	it('shows "Password is required" when submitting with email but no password', async () => {
		const user = userEvent.setup()
		render(<LoginPage />)
		await user.type(screen.getByPlaceholderText('you@example.com'), 'test@example.com')
		await user.click(screen.getByRole('button', { name: 'Sign in' }))
		expect(screen.getByText('Password is required')).toBeInTheDocument()
		expect(mockLogin).not.toHaveBeenCalled()
	})

	it('calls login with trimmed email and password on valid submit', async () => {
		mockLogin.mockResolvedValue(undefined)
		const user = userEvent.setup()
		render(<LoginPage />)
		await user.type(screen.getByPlaceholderText('you@example.com'), '  test@example.com  ')
		await user.type(screen.getByPlaceholderText('Your password'), 'secret123')
		await user.click(screen.getByRole('button', { name: 'Sign in' }))
		await waitFor(() => {
			expect(mockLogin).toHaveBeenCalledWith(
				{
					email: 'test@example.com',
					password: 'secret123',
				},
				undefined,
			)
		})
	})

	it('hands login the page it should return to when one sent the person here', async () => {
		mockLogin.mockResolvedValue(undefined)
		mockSearch = { redirect: '/connect/skjald?state=abc' }
		const user = userEvent.setup()
		render(<LoginPage />)
		await user.type(screen.getByPlaceholderText('you@example.com'), 'test@example.com')
		await user.type(screen.getByPlaceholderText('Your password'), 'secret123')
		await user.click(screen.getByRole('button', { name: 'Sign in' }))
		await waitFor(() => {
			expect(mockLogin).toHaveBeenCalledWith(
				{ email: 'test@example.com', password: 'secret123' },
				'/connect/skjald?state=abc',
			)
		})
	})

	it('shows loading state while login is in progress', async () => {
		let resolveLogin: (() => void) | undefined
		mockLogin.mockReturnValue(
			new Promise<void>((r) => {
				resolveLogin = r
			}),
		)
		const user = userEvent.setup()
		render(<LoginPage />)
		await user.type(screen.getByPlaceholderText('you@example.com'), 'test@example.com')
		await user.type(screen.getByPlaceholderText('Your password'), 'secret')
		await user.click(screen.getByRole('button', { name: 'Sign in' }))
		expect(screen.getByRole('button', { name: 'Signing in...' })).toBeDisabled()
		resolveLogin?.()
	})

	it('displays error message when login throws', async () => {
		mockLogin.mockRejectedValue(new Error('Invalid credentials'))
		const user = userEvent.setup()
		render(<LoginPage />)
		await user.type(screen.getByPlaceholderText('you@example.com'), 'test@example.com')
		await user.type(screen.getByPlaceholderText('Your password'), 'wrong')
		await user.click(screen.getByRole('button', { name: 'Sign in' }))
		await waitFor(() => {
			expect(screen.getByText('Invalid credentials')).toBeInTheDocument()
		})
	})

	it('clears error when user types in email field', async () => {
		const user = userEvent.setup()
		render(<LoginPage />)
		await user.click(screen.getByRole('button', { name: 'Sign in' }))
		expect(screen.getByText('Email is required')).toBeInTheDocument()
		await user.type(screen.getByPlaceholderText('you@example.com'), 'a')
		expect(screen.queryByText('Email is required')).not.toBeInTheDocument()
	})

	it('keeps the Sign up link on an email link, with the admin line under it', () => {
		mockSearch = { redirect: '/ws-1/objects/obj-1' }
		render(<LoginPage />)
		expect(screen.getByText('Ask your admin for an invite')).toBeInTheDocument()
		expect(screen.getByText("Don't have an account?")).toBeInTheDocument()
		expect(screen.getByText('Sign up').closest('a')).toHaveAttribute('href', '/signup')
	})

	it('keeps the Sign up link pointing at /signup when there is no redirect', () => {
		render(<LoginPage />)
		expect(screen.queryByText('Ask your admin for an invite')).not.toBeInTheDocument()
		expect(screen.getByText('Sign up').closest('a')).toHaveAttribute('href', '/signup')
	})
})
