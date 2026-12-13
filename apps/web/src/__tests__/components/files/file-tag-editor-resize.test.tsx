import { FileTagEditorPopover } from '@/components/files/file-tags'
import type { FileDetail } from '@/lib/api'
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-can-write', () => ({ useCanWrite: () => true }))
vi.mock('@/hooks/use-files', () => ({
	useFileTags: () => ({ data: [] }),
	useUpdateFile: () => ({ mutate: vi.fn(), isPending: false }),
}))

// Each useIsMobile reader registers its own matchMedia listener, and a browser can run them in
// separate renders. Firing them one at a time (each inside its own act) reproduces that.
const listeners = new Set<() => void>()
const realMatchMedia = window.matchMedia
const realWidth = window.innerWidth

function resizeTo(width: number) {
	;(window as { innerWidth: number }).innerWidth = width
	for (const listener of [...listeners]) act(() => listener())
}

beforeEach(() => {
	listeners.clear()
	window.matchMedia = ((query: string) => ({
		matches: false,
		media: query,
		onchange: null,
		addEventListener: (_: string, listener: () => void) => listeners.add(listener),
		removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
		addListener: () => undefined,
		removeListener: () => undefined,
		dispatchEvent: () => false,
	})) as unknown as typeof window.matchMedia
	;(window as { innerWidth: number }).innerWidth = 1200
})

afterEach(() => {
	window.matchMedia = realMatchMedia
	;(window as { innerWidth: number }).innerWidth = realWidth
})

describe('FileTagEditorPopover resize', () => {
	it('stays rendered when the window crosses the mobile breakpoint with the editor open', () => {
		const file = { id: 'file-1', workspaceId: 'ws-1', tags: [] } as unknown as FileDetail
		render(
			<FileTagEditorPopover file={file} open onOpenChange={() => undefined}>
				<button type="button">File actions</button>
			</FileTagEditorPopover>,
		)
		resizeTo(500)
		expect(screen.getByRole('textbox', { name: 'Tag name' })).toBeInTheDocument()
		resizeTo(1200)
		expect(screen.getByRole('textbox', { name: 'Tag name' })).toBeInTheDocument()
	})
})
