import { DoneWhenRow } from '@/components/objects/done-when-row'
import type { DoneWhen, GoAhead } from '@/lib/api'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', () => ({
	api: { objects: { takeBackGoAhead: vi.fn(), setDoneWhenLine: vi.fn() } },
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/hooks/use-can-write', () => ({ useCanWrite: () => true }))

const line = (
	id: string,
	state: DoneWhen['lines'][number]['state'],
): DoneWhen['lines'][number] => ({
	id,
	position: 0,
	text: `Line ${id}`,
	checked_by: 'code',
	needs_yes: false,
	reading: null,
	comparison: null,
	state,
	state_set_at: null,
})

const doneWhen = (over: Partial<DoneWhen> = {}): DoneWhen => ({
	object_id: 'o1',
	status: 'approved',
	version: 1,
	approved_by: 'human-1',
	approved_by_name: 'Sebastian',
	approved_at: '2026-12-03T08:00:00.000Z',
	lines: [line('a', 'true'), line('b', 'true'), line('c', 'not_checked'), line('d', 'false')],
	true_count: 2,
	total: 4,
	...over,
})

const goAhead: GoAhead = {
	id: 'g1',
	object_id: 'o1',
	granted_by: 'human-1',
	granted_by_name: 'Sebastian',
	via: 'chat',
	message_id: 42,
	granted_at: '2026-12-03T08:00:00.000Z',
}

function renderRow(done: DoneWhen | null | undefined, go: GoAhead | null | undefined) {
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<DoneWhenRow doneWhen={done} goAhead={go} objectId="o1" workspaceId="w1" />
		</QueryClientProvider>,
	)
}

describe('DoneWhenRow', () => {
	it('renders nothing with no list and no go-ahead', () => {
		const { container } = renderRow(null, null)
		expect(container).toBeEmptyDOMElement()
	})

	it('reads "Done when: 2 of 4 true" with one bar segment per line, lines closed', () => {
		const { container } = renderRow(doneWhen(), goAhead)
		const toggle = screen.getByRole('button', { name: /Done when: 2 of 4 true/ })
		expect(toggle).toHaveAttribute('aria-expanded', 'false')
		const bar = container.querySelector('[data-done-when-row] button [aria-hidden="true"].flex')
		expect(bar?.children).toHaveLength(4)
		expect(screen.queryByText('Line a')).toBeNull()
	})

	it('opens the lines on tap, with the ticks and tags as before', () => {
		renderRow(doneWhen(), goAhead)
		const toggle = screen.getByRole('button', { name: /Done when: 2 of 4 true/ })
		fireEvent.click(toggle)
		expect(toggle).toHaveAttribute('aria-expanded', 'true')
		expect(screen.getByRole('checkbox', { name: 'Line a' })).toBeChecked()
		expect(screen.getByRole('checkbox', { name: 'Line c' })).not.toBeChecked()
		fireEvent.click(toggle)
		expect(screen.queryByText('Line a')).toBeNull()
	})

	it('carries the go-ahead and Take back on the same row', () => {
		renderRow(doneWhen(), goAhead)
		const row = screen.getByRole('button', { name: 'Take back' }).closest('[data-done-when-row]')
		expect(row).toContainElement(screen.getByRole('button', { name: /Done when/ }))
	})

	it('says it is waiting for approval, in words, for a list not yet approved', () => {
		renderRow(doneWhen({ status: 'draft' }), null)
		expect(
			screen.getByRole('button', { name: 'Done when: waiting for your approval, 4 lines' }),
		).toBeInTheDocument()
	})

	it('shows only the go-ahead when there is no list', () => {
		renderRow(null, goAhead)
		expect(screen.queryByRole('button', { name: /Done when/ })).toBeNull()
		expect(screen.getByRole('button', { name: 'Take back' })).toBeInTheDocument()
	})

	it('shows only the row when there is a list and no go-ahead', () => {
		renderRow(doneWhen(), null)
		expect(screen.getByRole('button', { name: /Done when: 2 of 4 true/ })).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Take back' })).toBeNull()
	})
})
