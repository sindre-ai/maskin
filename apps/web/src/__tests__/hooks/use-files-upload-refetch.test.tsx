import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', () => ({
	api: {
		files: { get: vi.fn(), list: vi.fn(), createWithProgress: vi.fn() },
	},
}))

import { useAllFiles, useFile, useFiles, useUploadFile } from '@/hooks/use-files'
import { api } from '@/lib/api'
import { TestWrapper } from '../setup'

const shown = { id: 'f-shown', workspaceId: 'ws-1', name: 'shown.png' }
const uploaded = { id: 'f-new', workspaceId: 'ws-1', name: 'new.png' }

describe('uploading a file from the chat box', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(api.files.get).mockResolvedValue(shown as never)
		vi.mocked(api.files.list).mockResolvedValue([] as never)
		vi.mocked(api.files.createWithProgress).mockResolvedValue(uploaded as never)
	})

	it('does not refetch the files already on screen', async () => {
		const { result } = renderHook(
			() => ({
				image: useFile('ws-1', shown.id),
				attachments: useFiles('ws-1', { ids: [shown.id] }),
				all: useAllFiles('ws-1'),
				upload: useUploadFile('ws-1'),
			}),
			{ wrapper: TestWrapper },
		)
		await waitFor(() => {
			expect(result.current.image.data).toBeDefined()
			expect(result.current.attachments.data).toBeDefined()
			expect(result.current.all.data).toBeDefined()
		})
		const allBefore = vi.mocked(api.files.list).mock.calls.filter(([, p]) => !p?.ids).length

		// Twelve screenshots, one after the other, as in the report.
		for (let i = 0; i < 12; i++) {
			await act(async () => {
				await result.current.upload({ name: `s${i}.png` } as never)
			})
		}

		// Each lookup by id ran once: on first mount, never again.
		expect(api.files.get).toHaveBeenCalledTimes(1)
		const byId = vi.mocked(api.files.list).mock.calls.filter(([, p]) => p?.ids)
		expect(byId).toHaveLength(1)
		// The whole-workspace list is still refreshed, so the new file shows up in it.
		await waitFor(() => {
			const all = vi.mocked(api.files.list).mock.calls.filter(([, p]) => !p?.ids).length
			expect(all).toBeGreaterThan(allBefore)
		})
	})
})
