import { SocialSignInButtons } from '@/components/auth/social-sign-in-buttons'
import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockGoogleConfig = vi.fn()
const mockMicrosoftConfig = vi.fn()
const mockAppleConfig = vi.fn()

vi.mock('@/lib/api', () => ({
	api: {
		auth: {
			googleConfig: () => mockGoogleConfig(),
			microsoftConfig: () => mockMicrosoftConfig(),
			appleConfig: () => mockAppleConfig(),
		},
	},
}))

describe('SocialSignInButtons', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockAppleConfig.mockResolvedValue({ enabled: false })
	})

	it('draws nothing while both are off', async () => {
		mockGoogleConfig.mockResolvedValue({ enabled: false })
		mockMicrosoftConfig.mockResolvedValue({ enabled: false })
		const { container } = render(<SocialSignInButtons />)
		await waitFor(() => expect(mockMicrosoftConfig).toHaveBeenCalled())
		expect(screen.queryByRole('button')).not.toBeInTheDocument()
		expect(container.querySelector('.or-divider')).toBeNull()
	})

	it('shows only Microsoft, with its "or" line, when Google is off', async () => {
		mockGoogleConfig.mockResolvedValue({ enabled: false })
		mockMicrosoftConfig.mockResolvedValue({ enabled: true })
		const { container } = render(<SocialSignInButtons />)
		expect(await screen.findByRole('button', { name: /continue with microsoft/i })).toBeVisible()
		expect(screen.queryByRole('button', { name: /continue with google/i })).not.toBeInTheDocument()
		expect(container.querySelectorAll('.or-divider')).toHaveLength(1)
	})

	it('shows both buttons in one block, and the "or" line after the last one', async () => {
		mockGoogleConfig.mockResolvedValue({ enabled: true })
		mockMicrosoftConfig.mockResolvedValue({ enabled: true })
		const { container } = render(<SocialSignInButtons />)
		await screen.findByRole('button', { name: /continue with microsoft/i })
		await screen.findByRole('button', { name: /continue with google/i })
		const wrapper = container.firstElementChild
		expect(wrapper?.lastElementChild?.classList.contains('or-divider')).toBe(true)
		// The earlier line is hidden by the wrapper's own class, so the page shows one "or".
		expect(wrapper?.className).toContain('[&>.or-divider:not(:last-child)]:hidden')
	})

	it('puts Apple first, and keeps one "or" line after the last button', async () => {
		mockAppleConfig.mockResolvedValue({ enabled: true })
		mockGoogleConfig.mockResolvedValue({ enabled: true })
		mockMicrosoftConfig.mockResolvedValue({ enabled: true })
		const { container } = render(<SocialSignInButtons />)
		await screen.findByRole('button', { name: /continue with apple/i })
		await screen.findByRole('button', { name: /continue with microsoft/i })
		const labels = screen.getAllByRole('button').map((b) => b.textContent)
		expect(labels).toEqual([
			'Continue with Apple',
			'Continue with Google',
			'Continue with Microsoft',
		])
		expect(container.firstElementChild?.lastElementChild?.classList.contains('or-divider')).toBe(
			true,
		)
	})
})
