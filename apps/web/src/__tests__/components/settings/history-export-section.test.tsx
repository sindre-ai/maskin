import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildWorkspaceWithRole } from '../../factories'
import { TestWrapper } from '../../setup'

const mockExport = vi.fn()
const mockFlag = { current: true }
const mockWorkspace = { current: buildWorkspaceWithRole({ role: 'owner' }) }

vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({
		workspace: mockWorkspace.current,
		workspaceId: mockWorkspace.current.id,
		sseStatus: 'connected',
	}),
}))

vi.mock('@/hooks/use-feature-flag', () => ({
	useFeatureFlag: () => mockFlag.current,
}))

vi.mock('@/hooks/use-export-history', () => ({
	useExportHistory: () => ({ mutate: mockExport, isPending: false }),
}))

import { HistoryExportSection } from '@/components/settings/history-export-section'

function renderSection() {
	return render(
		<TestWrapper>
			<HistoryExportSection />
		</TestWrapper>,
	)
}

describe('HistoryExportSection', () => {
	beforeEach(() => {
		mockExport.mockClear()
		mockFlag.current = true
		mockWorkspace.current = buildWorkspaceWithRole({ role: 'owner' })
	})

	it('shows the export button to an owner and exports all of history by default', async () => {
		renderSection()
		await userEvent.click(screen.getByRole('button', { name: 'Export history' }))
		expect(mockExport).toHaveBeenCalledWith({ from: undefined, to: undefined })
	})

	it('sends the dates when they are filled in', async () => {
		renderSection()
		await userEvent.type(screen.getByLabelText('From date'), '2026-12-01')
		await userEvent.type(screen.getByLabelText('To date'), '2026-12-24')
		await userEvent.click(screen.getByRole('button', { name: 'Export history' }))
		expect(mockExport).toHaveBeenCalledWith({ from: '2026-12-01', to: '2026-12-24' })
	})

	it('also shows it to an admin', () => {
		mockWorkspace.current = buildWorkspaceWithRole({ role: 'admin' })
		renderSection()
		expect(screen.getByRole('button', { name: 'Export history' })).toBeTruthy()
	})

	it('is hidden for a member, and while the flag is off', () => {
		mockWorkspace.current = buildWorkspaceWithRole({ role: 'member' })
		const { unmount } = renderSection()
		expect(screen.queryByRole('button', { name: 'Export history' })).toBeNull()
		unmount()

		mockWorkspace.current = buildWorkspaceWithRole({ role: 'owner' })
		mockFlag.current = false
		renderSection()
		expect(screen.queryByRole('button', { name: 'Export history' })).toBeNull()
	})
})
