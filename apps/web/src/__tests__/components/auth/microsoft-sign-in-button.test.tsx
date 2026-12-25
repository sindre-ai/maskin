import { MicrosoftSignInButton } from '@/components/auth/microsoft-sign-in-button'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockMicrosoftConfig = vi.fn()

vi.mock('@/lib/api', () => ({
	api: { auth: { microsoftConfig: () => mockMicrosoftConfig() } },
}))

describe('MicrosoftSignInButton', () => {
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
		mockMicrosoftConfig.mockResolvedValue({ enabled: false })
		render(<MicrosoftSignInButton />)
		await waitFor(() => expect(mockMicrosoftConfig).toHaveBeenCalled())
		expect(
			screen.queryByRole('button', { name: /continue with microsoft/i }),
		).not.toBeInTheDocument()
	})

	it('draws nothing when the answer cannot be read', async () => {
		mockMicrosoftConfig.mockRejectedValue(new Error('offline'))
		render(<MicrosoftSignInButton />)
		await waitFor(() => expect(mockMicrosoftConfig).toHaveBeenCalled())
		expect(
			screen.queryByRole('button', { name: /continue with microsoft/i }),
		).not.toBeInTheDocument()
	})

	it('starts the Microsoft flow with a full navigation when tapped', async () => {
		mockMicrosoftConfig.mockResolvedValue({ enabled: true })
		render(<MicrosoftSignInButton />)
		await userEvent.click(await screen.findByRole('button', { name: /continue with microsoft/i }))
		expect(assign).toHaveBeenCalledWith('/api/auth/microsoft/start')
	})

	it('carries the page the person was sent from', async () => {
		mockMicrosoftConfig.mockResolvedValue({ enabled: true })
		render(<MicrosoftSignInButton redirect="/oauth/authorize?client_id=x" />)
		await userEvent.click(await screen.findByRole('button', { name: /continue with microsoft/i }))
		expect(assign).toHaveBeenCalledWith(
			`/api/auth/microsoft/start?redirect=${encodeURIComponent('/oauth/authorize?client_id=x')}`,
		)
	})
})
