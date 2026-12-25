import { AppleSignInButton } from '@/components/auth/apple-sign-in-button'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockAppleConfig = vi.fn()

vi.mock('@/lib/api', () => ({
	api: { auth: { appleConfig: () => mockAppleConfig() } },
}))

describe('AppleSignInButton', () => {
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
		mockAppleConfig.mockResolvedValue({ enabled: false })
		render(<AppleSignInButton />)
		await waitFor(() => expect(mockAppleConfig).toHaveBeenCalled())
		expect(screen.queryByRole('button', { name: /continue with apple/i })).not.toBeInTheDocument()
	})

	it('draws nothing when the answer cannot be read', async () => {
		mockAppleConfig.mockRejectedValue(new Error('offline'))
		render(<AppleSignInButton />)
		await waitFor(() => expect(mockAppleConfig).toHaveBeenCalled())
		expect(screen.queryByRole('button', { name: /continue with apple/i })).not.toBeInTheDocument()
	})

	it('starts the Apple flow with a full navigation when tapped', async () => {
		mockAppleConfig.mockResolvedValue({ enabled: true })
		render(<AppleSignInButton />)
		await userEvent.click(await screen.findByRole('button', { name: /continue with apple/i }))
		expect(assign).toHaveBeenCalledWith('/api/auth/apple/start')
	})

	it('carries the page the person was sent from', async () => {
		mockAppleConfig.mockResolvedValue({ enabled: true })
		render(<AppleSignInButton redirect="/oauth/authorize?client_id=x" />)
		await userEvent.click(await screen.findByRole('button', { name: /continue with apple/i }))
		expect(assign).toHaveBeenCalledWith(
			`/api/auth/apple/start?redirect=${encodeURIComponent('/oauth/authorize?client_id=x')}`,
		)
	})
})
