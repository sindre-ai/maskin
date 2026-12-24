import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { type ReactNode, createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const get = vi.fn()

vi.mock('@/lib/api', () => ({
	api: { objects: { get: (...args: unknown[]) => get(...args) } },
}))

import { useLinkedDrafts } from '@/hooks/use-linked-drafts'

const WORKSPACE = 'ws-1'
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const links = (count: number) =>
	Array.from(
		{ length: count },
		(_, i) => `- [Draft ${i}](https://maskin.io/w/objects/${id(i)})`,
	).join('\n')

const wrapper = ({ children }: { children: ReactNode }) =>
	createElement(
		QueryClientProvider,
		{ client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
		children,
	)

beforeEach(() => {
	get.mockReset()
	get.mockImplementation(async (objectId: string) => ({
		id: objectId,
		workspaceId: WORKSPACE,
		content: 'Hello',
		preview: { kind: 'email' },
	}))
})

describe('useLinkedDrafts', () => {
	it('reads nothing for a message with one link', () => {
		renderHook(() => useLinkedDrafts(WORKSPACE, links(1), undefined, true), { wrapper })
		expect(get).not.toHaveBeenCalled()
	})

	it('reads nothing for a message that is not an agent message', () => {
		renderHook(() => useLinkedDrafts(WORKSPACE, links(5), undefined, false), { wrapper })
		expect(get).not.toHaveBeenCalled()
	})

	it('reads at most two cards of links and makes cards of ten', async () => {
		const { result } = renderHook(() => useLinkedDrafts(WORKSPACE, links(30), undefined, true), {
			wrapper,
		})
		await waitFor(() => expect(result.current.batches.map((b) => b.length)).toEqual([10, 10]))
		expect(get).toHaveBeenCalledTimes(20)
	})

	it('batches 17 drafts as 10 and 7', async () => {
		const { result } = renderHook(() => useLinkedDrafts(WORKSPACE, links(17), undefined, true), {
			wrapper,
		})
		await waitFor(() => expect(result.current.batches.map((b) => b.length)).toEqual([10, 7]))
	})
})
