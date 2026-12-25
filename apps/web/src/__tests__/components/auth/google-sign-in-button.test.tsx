import { GoogleSignInButton } from '@/components/auth/google-sign-in-button'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockGoogleConfig = vi.fn()

vi.mock('@/lib/api', () => ({
	api: { auth: { googleConfig: () => mockGoogleConfig() } },
}))

describe('GoogleSignInButton', () => {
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

	it('draws nothing while the server says it is off', async () => {
		mockGoogleConfig.mockResolvedValue({ enabled: false })
		render(<GoogleSignInButton />)
		await waitFor(() => expect(mockGoogleConfig).toHaveBeenCalled())
		expect(screen.queryByRole('button', { name: /continue with google/i })).not.toBeInTheDocument()
	})

	it('draws nothing when the answer cannot be read', async () => {
		mockGoogleConfig.mockRejectedValue(new Error('offline'))
		render(<GoogleSignInButton />)
		await waitFor(() => expect(mockGoogleConfig).toHaveBeenCalled())
		expect(screen.queryByRole('button', { name: /continue with google/i })).not.toBeInTheDocument()
	})

	it('starts the Google flow with a full navigation when tapped', async () => {
		mockGoogleConfig.mockResolvedValue({ enabled: true })
		render(<GoogleSignInButton />)
		await userEvent.click(await screen.findByRole('button', { name: /continue with google/i }))
		expect(assign).toHaveBeenCalledWith('/api/auth/google/start')
	})

	it('carries the page the person was sent from', async () => {
		mockGoogleConfig.mockResolvedValue({ enabled: true })
		render(<GoogleSignInButton redirect="/oauth/authorize?client_id=x" />)
		await userEvent.click(await screen.findByRole('button', { name: /continue with google/i }))
		expect(assign).toHaveBeenCalledWith(
			`/api/auth/google/start?redirect=${encodeURIComponent('/oauth/authorize?client_id=x')}`,
		)
	})
})
