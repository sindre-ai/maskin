import { QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/analytics', () => ({ trackEvent: vi.fn() }))
vi.mock('@/lib/api', () => ({
	api: {
		files: { get: vi.fn(), list: vi.fn() },
		sessions: { get: vi.fn() },
	},
}))

import { useAllFiles, useFile, useFiles } from '@/hooks/use-files'
import { api } from '@/lib/api'
import type { SSEEvent } from '@/lib/sse'
import { invalidateFromSSE } from '@/lib/sse-invalidation'
import { createTestQueryClient } from '../setup'

const shown = { id: 'f-shown', workspaceId: 'ws-1', name: 'shown.png' }

function fileEvent(action: string, id: string): SSEEvent {
	return {
		id: `e-${id}`,
		action,
		workspace_id: 'ws-1',
		actor_id: 'a-1',
		entity_type: 'file',
		entity_id: id,
		event_id: `e-${id}`,
	}
}

describe('file events from the server', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(api.files.get).mockResolvedValue(shown as never)
		vi.mocked(api.files.list).mockResolvedValue([] as never)
	})

	function mount() {
		const queryClient = createTestQueryClient()
		const wrapper = ({ children }: { children: React.ReactNode }) =>
			React.createElement(QueryClientProvider, { client: queryClient }, children)
		const hook = renderHook(
			() => ({
				image: useFile('ws-1', shown.id),
				attachments: useFiles('ws-1', { ids: [shown.id] }),
				all: useAllFiles('ws-1'),
			}),
			{ wrapper },
		)
		return { queryClient, ...hook }
	}

	it('does not refetch the files on screen when twelve files are created', async () => {
		const { queryClient, result } = mount()
		await waitFor(() => {
			expect(result.current.image.data).toBeDefined()
			expect(result.current.attachments.data).toBeDefined()
			expect(result.current.all.data).toBeDefined()
		})
		const allBefore = vi.mocked(api.files.list).mock.calls.filter(([, p]) => !p?.ids).length

		for (let i = 0; i < 12; i++) {
			invalidateFromSSE(queryClient, 'ws-1', fileEvent('created', `new-${i}`))
		}

		await waitFor(() => {
			const all = vi.mocked(api.files.list).mock.calls.filter(([, p]) => !p?.ids).length
			expect(all).toBeGreaterThan(allBefore)
		})
		expect(api.files.get).toHaveBeenCalledTimes(1)
		const byId = vi.mocked(api.files.list).mock.calls.filter(([, p]) => p?.ids)
		expect(byId).toHaveLength(1)
	})

	it('still refetches a file after it is updated', async () => {
		const { queryClient, result } = mount()
		await waitFor(() => expect(result.current.image.data).toBeDefined())

		invalidateFromSSE(queryClient, 'ws-1', fileEvent('updated', shown.id))

		await waitFor(() => expect(api.files.get).toHaveBeenCalledTimes(2))
	})
})
