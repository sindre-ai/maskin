import { ViewerStage } from '@/components/files/viewer-stage'
import { type FileDetail, api } from '@/lib/api'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

function largeFile(overrides: Partial<FileDetail> = {}): FileDetail {
	return {
		id: 'file-1',
		workspaceId: 'ws-1',
		name: 'notes.txt',
		description: null,
		tags: [],
		mimeType: 'text/plain',
		sizeBytes: 20 * 1024 * 1024,
		storageKey: 'workspaces/ws-1/files/file-1',
		createdBy: 'actor-1',
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		content: '',
		encoding: 'base64',
		contentOmitted: true,
		downloadUrl: 'http://localhost:9000/notes.txt',
		url: 'http://localhost:5173/ws-1/files/file-1',
		annotations: [],
		...overrides,
	}
}

describe('ViewerStage: files above 10 MB', () => {
	afterEach(() => vi.restoreAllMocks())

	it('streams the bytes in and previews a large text file', async () => {
		const raw = vi
			.spyOn(api.files, 'raw')
			.mockResolvedValue(new TextEncoder().encode('hello from a big file').buffer as ArrayBuffer)
		render(<ViewerStage file={largeFile()} />)
		expect(await screen.findByText('hello from a big file')).toBeTruthy()
		expect(raw).toHaveBeenCalledWith('ws-1', 'file-1', expect.any(AbortSignal))
	})

	it('keeps download only above 50 MB without fetching anything', () => {
		const raw = vi.spyOn(api.files, 'raw')
		render(<ViewerStage file={largeFile({ sizeBytes: 60 * 1024 * 1024 })} />)
		expect(screen.getByText('Preview not available')).toBeTruthy()
		expect(raw).not.toHaveBeenCalled()
	})

	it('falls back to download only when the bytes cannot be read', async () => {
		vi.spyOn(api.files, 'raw').mockRejectedValue(new Error('boom'))
		render(<ViewerStage file={largeFile()} />)
		await waitFor(() => expect(screen.getByText('Preview not available')).toBeTruthy())
	})
})
