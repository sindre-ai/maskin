import { FilePropertiesSidebar } from '@/components/objects/object-properties-sidebar'
import { PropertiesSidebarProvider } from '@/components/objects/properties-sidebar-provider'
import type { FileDetail } from '@/lib/api'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))

const FILE = {
	id: 'file-1',
	workspaceId: 'ws-1',
	name: 'mandates-spec.md',
	mimeType: 'text/markdown',
	sizeBytes: 25190,
	createdAt: '2026-08-01T00:00:00Z',
} as FileDetail

function mount(authorName: string | null, onEscape = vi.fn(), onOpenChange = vi.fn()) {
	render(
		<PropertiesSidebarProvider
			open
			onOpenChange={onOpenChange}
			openMobile={false}
			onOpenMobileChange={() => undefined}
		>
			<FilePropertiesSidebar file={FILE} authorName={authorName} open onEscape={onEscape} />
		</PropertiesSidebarProvider>,
	)
	return { onEscape, onOpenChange }
}

describe('FilePropertiesSidebar', () => {
	it('lists name, type, size, added by and added', () => {
		mount('Strategist')

		expect(screen.getByRole('dialog', { name: 'Properties' })).toBeInTheDocument()
		for (const label of ['name', 'type', 'size', 'added by', 'added']) {
			expect(screen.getByText(label)).toBeInTheDocument()
		}
		expect(screen.getByText('mandates-spec.md')).toBeInTheDocument()
		expect(screen.getByText('Markdown')).toBeInTheDocument()
		expect(screen.getByText('24.6 KB')).toBeInTheDocument()
		expect(screen.getByText('Strategist')).toBeInTheDocument()
	})

	it('leaves out added by when the author is unknown', () => {
		mount(null)

		expect(screen.queryByText('added by')).toBeNull()
	})

	it('moves focus to the close button when it opens', () => {
		mount('Strategist')

		expect(screen.getByRole('button', { name: 'Collapse properties' })).toHaveFocus()
	})

	it('closes on Escape and from the close button', () => {
		const { onEscape, onOpenChange } = mount('Strategist')

		fireEvent.keyDown(screen.getByRole('button', { name: 'Collapse properties' }), {
			key: 'Escape',
		})
		expect(onEscape).toHaveBeenCalledTimes(1)

		fireEvent.click(screen.getByRole('button', { name: 'Collapse properties' }))
		expect(onOpenChange).toHaveBeenCalledWith(false)
	})
})
