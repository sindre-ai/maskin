import { act, fireEvent, render, screen } from '@testing-library/react'
import type React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Pull the page component off the mocked createFileRoute, same shape as
// loops-detail.test.tsx.
vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../mocks/router')
	return {
		...mockTanStackRouter(),
		createFileRoute: () => (options: Record<string, unknown>) => ({
			...options,
			fullPath: '/_authed/$workspaceId/files/$fileId',
			useParams: () => ({ fileId: 'file-1' }),
			useSearch: () => ({}),
		}),
	}
})

vi.mock('@/lib/workspace-context', () => ({
	useWorkspace: () => ({ workspaceId: 'ws-1', workspace: { settings: {} } }),
}))
vi.mock('@/hooks/use-can-write', () => ({ useCanWrite: () => true }))
vi.mock('@/hooks/use-mobile', () => ({
	useIsMobile: () => false,
	useIsDesktopViewport: () => true,
}))
vi.mock('@/hooks/use-files', () => ({
	useFile: () => ({
		data: {
			id: 'file-1',
			name: 'deck.html',
			tags: [],
			mimeType: 'text/html',
			encoding: 'utf8',
			content: '<html></html>',
		},
		isLoading: false,
		error: null,
	}),
	useUpdateFile: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock('@/hooks/use-document-title', () => ({ useDocumentTitle: () => {} }))
vi.mock('@/hooks/use-attaching-objects', () => ({ useAttachingObjects: () => ({ data: [] }) }))
vi.mock('@/hooks/use-actors', () => ({ useActors: () => ({ data: [] }) }))
vi.mock('@/hooks/use-file-comments', () => ({
	useFileComments: () => ({ data: [] }),
	useFileRoundReceivers: () => ({ data: [] }),
	useCreateFileComment: () => ({ mutate: vi.fn(), mutateAsync: vi.fn() }),
	useUpdateFileComment: () => ({ mutate: vi.fn(), mutateAsync: vi.fn() }),
	useSendFileCommentsRound: () => ({ mutate: vi.fn(), mutateAsync: vi.fn() }),
}))
vi.mock('@/hooks/use-workspaces', () => ({
	useUpdateWorkspace: () => ({ mutate: vi.fn() }),
}))
vi.mock('@/hooks/use-viewer-preferences', () => ({
	useViewerPreferences: () => ({
		variantOverride: 'auto',
		mockupPreset: 'desktop',
		setVariantOverride: vi.fn(),
		setMockupPreset: vi.fn(),
	}),
}))
// The Browse and Review control lives in the header actions, so the mock renders them.
vi.mock('@/components/layout/page-header', () => ({
	PageHeader: ({ actions }: { actions?: React.ReactNode }) => <div>{actions}</div>,
}))
vi.mock('@/components/files/provenance-strip', () => ({ ProvenanceStrip: () => null }))
vi.mock('@/components/files/viewer-stage', () => ({ ViewerStage: () => null }))
vi.mock('@/components/objects/linked-objects', () => ({ LinkedObjectsForFile: () => null }))
vi.mock('@/components/files/review-panel', () => ({
	ReviewPanel: ({ onClose }: { onClose?: () => void }) => (
		<div data-testid="review-panel">
			<button type="button" onClick={onClose}>
				Close review panel
			</button>
		</div>
	),
}))

import { Route } from '@/routes/_authed/$workspaceId/files/$fileId'

function renderRoute() {
	const Component = (Route as unknown as { component: React.ComponentType }).component
	return render(<Component />)
}

function press(init: KeyboardEventInit) {
	act(() => {
		window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
	})
}

describe('files/$fileId Browse and Review control', () => {
	beforeEach(() => {
		document.body.innerHTML = ''
	})

	it('opens in Browse with the Browse hint line', () => {
		renderRoute()
		expect(screen.getByTestId('mode-browse').getAttribute('aria-pressed')).toBe('true')
		expect(screen.getByTestId('mode-review').getAttribute('aria-pressed')).toBe('false')
		expect(screen.getByTestId('mode-hint').textContent).toBe('Browse mode: use the mockup')
	})

	it('shows the Alt hint in Review and goes back with the Browse control', () => {
		renderRoute()
		fireEvent.click(screen.getByTestId('mode-review'))
		expect(screen.getByTestId('mode-review').getAttribute('aria-pressed')).toBe('true')
		expect(screen.getByTestId('mode-hint').textContent).toBe('Hold Alt to click through')
		fireEvent.click(screen.getByTestId('mode-browse'))
		expect(screen.getByTestId('mode-hint').textContent).toBe('Browse mode: use the mockup')
	})

	it('switches with R and B', () => {
		renderRoute()
		press({ key: 'r' })
		expect(screen.getByTestId('mode-hint').textContent).toBe('Hold Alt to click through')
		press({ key: 'b' })
		expect(screen.getByTestId('mode-hint').textContent).toBe('Browse mode: use the mockup')
	})
})

describe('files/$fileId closing the Review panel', () => {
	beforeEach(() => {
		document.body.innerHTML = ''
	})

	it('closes with the close button and opens again with R', () => {
		renderRoute()
		press({ key: 'r' })
		expect(screen.getByTestId('review-panel')).toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Close review panel' }))
		expect(screen.queryByTestId('review-panel')).not.toBeInTheDocument()
		press({ key: 'b' })
		press({ key: 'r' })
		expect(screen.getByTestId('review-panel')).toBeInTheDocument()
	})

	it('closes with Esc once Review is left', () => {
		renderRoute()
		press({ key: 'r' })
		press({ key: 'Escape' })
		// The first Esc leaves Review and keeps the panel.
		expect(screen.getByTestId('mode-hint').textContent).toBe('Browse mode: use the mockup')
		expect(screen.getByTestId('review-panel')).toBeInTheDocument()
		press({ key: 'Escape' })
		expect(screen.queryByTestId('review-panel')).not.toBeInTheDocument()
	})
})
