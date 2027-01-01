import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { buildWorkspaceWithRole } from '../factories'

const mockMutate = vi.fn()
const mockSavePreferences = vi.fn()
let mockSavedTimezone: string | null = null

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../mocks/router')
	return {
		...mockTanStackRouter(),
		createFileRoute: () => (options: Record<string, unknown>) => options,
	}
})

vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	// Keep the real WorkspaceContext: useCanWrite reads it directly.
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({
		workspaceId: 'ws-1',
		workspace: buildWorkspaceWithRole({ name: 'My Workspace' }),
	}),
}))

vi.mock('@/hooks/use-workspaces', () => ({
	useUpdateWorkspace: () => ({ mutate: mockMutate, isPending: false }),
}))

vi.mock('@/hooks/use-actors', () => ({
	useUpdateActor: () => ({ mutate: vi.fn(), isPending: false }),
}))

vi.mock('@/hooks/use-notification-preferences', () => ({
	useNotificationPreferences: () => ({
		data: { timezone: mockSavedTimezone },
		isSuccess: true,
	}),
	useUpdateNotificationPreferences: () => ({ mutate: mockSavePreferences, isPending: false }),
}))

vi.mock('@/lib/theme', () => ({
	useTheme: () => ({ theme: 'light', setTheme: vi.fn() }),
}))

vi.mock('@/hooks/use-export-history', () => ({
	useExportHistory: () => ({ mutate: vi.fn(), isPending: false }),
}))

vi.mock('@/hooks/use-enabled-modules', () => ({
	useEnabledModules: () => [],
}))

vi.mock('@/hooks/use-custom-extensions', () => ({
	useCustomExtensions: () => [],
}))

vi.mock('@maskin/module-sdk', () => ({
	getAllWebModules: () => [],
	getWebModule: () => null,
}))

vi.mock('sonner', () => ({
	toast: { error: vi.fn(), success: vi.fn() },
}))

vi.mock('@/components/shared/route-error', () => ({
	RouteError: () => <div>Error</div>,
}))

import { Route } from '@/routes/_authed/$workspaceId/settings/index'
import { toast } from 'sonner'

const GeneralPage = (Route as unknown as { component: React.FC }).component

describe('GeneralPage', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockSavedTimezone = 'Europe/Copenhagen'
		localStorage.setItem('maskin-actor', JSON.stringify({ id: 'a-1', name: 'A', type: 'human' }))
	})

	it('renders workspace name input with current value', () => {
		render(<GeneralPage />)
		const input = screen.getByDisplayValue('My Workspace')
		expect(input).toBeInTheDocument()
	})

	it('disables Save button when name matches current workspace name', () => {
		render(<GeneralPage />)
		const saveButton = screen.getByRole('button', { name: 'Save' })
		expect(saveButton).toBeDisabled()
	})

	it('enables Save button when name is changed', async () => {
		const user = userEvent.setup()
		render(<GeneralPage />)
		const input = screen.getByDisplayValue('My Workspace')
		await user.clear(input)
		await user.type(input, 'New Name')
		expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
	})

	it('calls updateWorkspace.mutate with new name on save', async () => {
		const user = userEvent.setup()
		render(<GeneralPage />)
		const input = screen.getByDisplayValue('My Workspace')
		await user.clear(input)
		await user.type(input, 'New Name')
		await user.click(screen.getByRole('button', { name: 'Save' }))
		expect(mockMutate).toHaveBeenCalledWith({ name: 'New Name' }, expect.anything())
	})

	it('confirms a successful save with a toast', async () => {
		const user = userEvent.setup()
		render(<GeneralPage />)
		const input = screen.getByDisplayValue('My Workspace')
		await user.clear(input)
		await user.type(input, 'New Name')
		await user.click(screen.getByRole('button', { name: 'Save' }))

		const [, options] = mockMutate.mock.calls[0] as [unknown, { onSuccess: () => void }]
		options.onSuccess()
		expect(toast.success).toHaveBeenCalledWith('Workspace name saved')
	})

	it('renders theme picker with light/dark/system options', () => {
		render(<GeneralPage />)
		expect(screen.getByText('Light')).toBeInTheDocument()
		expect(screen.getByText('Dark')).toBeInTheDocument()
		expect(screen.getByText('System')).toBeInTheDocument()
	})

	// Extensions has its own rail section (mockup 2778-2789) and is not part of
	// General — rendering ExtensionsManager here mounted the same component twice.
	it('does not render the extensions manager on General', () => {
		render(<GeneralPage />)
		expect(screen.queryByText('Extensions')).not.toBeInTheDocument()
	})

	it('renders the general sections as titled blocks in order', () => {
		render(<GeneralPage />)
		const headings = screen.getAllByRole('heading').map((h) => h.textContent)
		expect(headings).toEqual([
			'Workspace',
			'Default workspace',
			'Language',
			'Timezone',
			'Appearance',
			'Privacy and data',
			'Workspace tools',
			'History',
			'Devices',
			'Danger zone',
		])
	})

	it('shows the timezone picker and saves nothing when a zone is already saved', () => {
		render(<GeneralPage />)
		expect(screen.getByRole('combobox', { name: 'Your timezone' })).toBeInTheDocument()
		expect(mockSavePreferences).not.toHaveBeenCalled()
	})

	// Saving a zone arms the daily briefing push, so the one-time prefill leaves the switch off.
	it('saves the browser zone once, with the briefing off, when none is saved', () => {
		mockSavedTimezone = null
		const { rerender } = render(<GeneralPage />)
		rerender(<GeneralPage />)
		expect(mockSavePreferences).toHaveBeenCalledTimes(1)
		expect(mockSavePreferences).toHaveBeenCalledWith({
			timezone: expect.any(String),
			briefing_enabled: false,
		})
	})

	it('links Workspace tools to the triggers page and Devices to device sign-in', () => {
		render(<GeneralPage />)
		expect(screen.getByRole('link', { name: 'Triggers' })).toHaveAttribute(
			'href',
			'/$workspaceId/triggers',
		)
		expect(screen.getByRole('link', { name: 'Sign in on Apple TV' })).toHaveAttribute('href', '/tv')
		expect(screen.getByText('Every trigger, including ones not tied to a flow')).toBeInTheDocument()
		expect(screen.getByText('Apple TV, Mac or a maskin://connect link')).toBeInTheDocument()
	})
})
