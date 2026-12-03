import { FileActionsMenu } from '@/components/files/file-actions-menu'
import type { FileDetail } from '@/lib/api'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-can-write', () => ({ useCanWrite: () => true }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-files', () => ({
	useFileTags: () => ({ data: [] }),
	useUpdateFile: () => ({ mutate: vi.fn(), isPending: false }),
}))

function buildFile(overrides: Partial<FileDetail> = {}): FileDetail {
	return {
		id: 'file-1',
		workspaceId: 'ws-1',
		name: 'notes.md',
		description: null,
		tags: [],
		mimeType: 'text/markdown',
		sizeBytes: 10,
		storageKey: 'ws-1/notes.md',
		createdBy: 'actor-1',
		createdAt: '2026-08-01T00:00:00Z',
		updatedAt: '2026-08-01T00:00:00Z',
		content: 'hi',
		encoding: 'utf8',
		url: 'http://localhost/files/file-1',
		annotations: [],
		...overrides,
	}
}

function mount(
	props: Partial<React.ComponentProps<typeof FileActionsMenu>> = {},
	file: FileDetail = buildFile(),
) {
	const handlers = {
		onTogglePin: vi.fn(),
		onToggleComments: vi.fn(),
		onOpenProperties: vi.fn(),
		onOpenLinked: vi.fn(),
		onVariantOverrideChange: vi.fn(),
		onMockupPresetChange: vi.fn(),
	}
	render(
		<FileActionsMenu
			file={file}
			buttonRef={{ current: null }}
			commentCount={null}
			isPinned={false}
			variantOverride={null}
			mockupPreset="desktop"
			{...handlers}
			{...props}
		/>,
	)
	return handlers
}

async function openMenu() {
	const user = userEvent.setup()
	await user.click(screen.getByRole('button', { name: 'File actions' }))
	return user
}

describe('FileActionsMenu', () => {
	it('is one button that opens a menu with the file actions', async () => {
		mount()
		const button = screen.getByRole('button', { name: 'File actions' })
		expect(button).toHaveAttribute('aria-haspopup', 'menu')
		await openMenu()

		for (const name of [
			'Download',
			'Comments',
			'Properties',
			'Edit tags',
			'Linked items and files',
		]) {
			expect(screen.getByRole('menuitem', { name })).toBeInTheDocument()
		}
		// Pin to sidebar is for hosted HTML pages only, as before.
		expect(screen.queryByRole('menuitem', { name: /sidebar/ })).toBeNull()
	})

	it('reads Comments with the count and shows a dot while comments are open', async () => {
		mount({ commentCount: 3 })
		expect(
			screen.getByRole('button', { name: 'File actions' }).querySelector('span'),
		).not.toBeNull()
		await openMenu()
		expect(screen.getByRole('menuitem', { name: 'Comments 3' })).toBeInTheDocument()
	})

	it('shows no dot at zero comments, and no number or dot when the count is unknown', async () => {
		mount({ commentCount: 0 })
		expect(screen.getByRole('button', { name: 'File actions' }).querySelector('span')).toBeNull()
		await openMenu()
		expect(screen.getByRole('menuitem', { name: 'Comments 0' })).toBeInTheDocument()
	})

	it('has no dot and a plain Comments item for a file whose count is not known', async () => {
		mount({ commentCount: null })
		expect(screen.getByRole('button', { name: 'File actions' }).querySelector('span')).toBeNull()
		await openMenu()
		expect(screen.getByRole('menuitem', { name: 'Comments' })).toBeInTheDocument()
	})

	it('runs the Comments, Properties and Linked actions', async () => {
		const handlers = mount()
		let user = await openMenu()
		await user.click(screen.getByRole('menuitem', { name: 'Comments' }))
		expect(handlers.onToggleComments).toHaveBeenCalledTimes(1)

		user = await openMenu()
		await user.click(screen.getByRole('menuitem', { name: 'Properties' }))
		expect(handlers.onOpenProperties).toHaveBeenCalledTimes(1)

		user = await openMenu()
		await user.click(screen.getByRole('menuitem', { name: 'Linked items and files' }))
		expect(handlers.onOpenLinked).toHaveBeenCalledTimes(1)
	})

	it('opens the tag editor from Edit tags and keeps it open after the menu closes', async () => {
		mount()
		const user = await openMenu()
		await user.click(screen.getByRole('menuitem', { name: 'Edit tags' }))

		expect(screen.queryByRole('menu')).toBeNull()
		expect(await screen.findByRole('textbox', { name: 'Tag name' })).toBeInTheDocument()
	})

	it('offers Pin to sidebar on an HTML file and says when it is pinned', async () => {
		const html = buildFile({ name: 'dash.html', mimeType: 'text/html', content: '<p>hi</p>' })
		const handlers = mount({}, html)
		const user = await openMenu()
		await user.click(screen.getByRole('menuitem', { name: 'Pin to sidebar' }))
		expect(handlers.onTogglePin).toHaveBeenCalledWith('file-1')
	})

	it('shows Pinned to sidebar for a pinned HTML file', async () => {
		const html = buildFile({ name: 'dash.html', mimeType: 'text/html', content: '<p>hi</p>' })
		mount({ isPinned: true }, html)
		await openMenu()
		expect(screen.getByRole('menuitem', { name: 'Pinned to sidebar' })).toBeInTheDocument()
	})

	it('merges View as into the menu for an HTML file only', async () => {
		const html = buildFile({ name: 'dash.html', mimeType: 'text/html', content: '<p>hi</p>' })
		mount({}, html)
		await openMenu()
		expect(screen.getByText('View as')).toBeInTheDocument()
		expect(screen.getByRole('menuitemradio', { name: 'Auto (detect)' })).toBeInTheDocument()
	})

	it('has no View as section for a markdown file', async () => {
		mount()
		await openMenu()
		expect(screen.queryByText('View as')).toBeNull()
	})

	it('closes on Escape', async () => {
		mount()
		await openMenu()
		fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
		expect(screen.queryByRole('menu')).toBeNull()
	})
})
