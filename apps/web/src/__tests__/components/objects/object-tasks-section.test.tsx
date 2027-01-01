import { ObjectTasksSection } from '@/components/objects/object-tasks-section'
import type { ObjectWorkState } from '@/hooks/use-object-work-state'
import { render, screen, within } from '@testing-library/react'
import { vi } from 'vitest'
import { buildObjectResponse } from '../../factories'

vi.mock('@tanstack/react-router', () => ({
	Link: ({ children, ...rest }: { children: React.ReactNode }) => <a {...rest}>{children}</a>,
}))

const DAY = 24 * 60 * 60 * 1000

describe('ObjectTasksSection', () => {
	it('uses the list words: Done, Working, Waiting on you, Stalled, Not started', () => {
		const tasks = [
			buildObjectResponse({ id: 't1', type: 'task', title: 'Done one', status: 'done' }),
			buildObjectResponse({
				id: 't2',
				type: 'task',
				title: 'Working one',
				status: 'in_progress',
				activeSessionId: 's2',
				active_session_state: 'running',
			}),
			buildObjectResponse({
				id: 't3',
				type: 'task',
				title: 'Waiting one',
				status: 'todo',
				metadata: { human_decision: true },
			}),
			buildObjectResponse({
				id: 't4',
				type: 'task',
				title: 'Stalled one',
				status: 'in_progress',
				updatedAt: new Date(Date.now() - 2 * DAY).toISOString(),
			}),
			buildObjectResponse({ id: 't5', type: 'task', title: 'Idle one', status: 'todo' }),
		]
		const workState: ObjectWorkState = {
			status: 'ready',
			result: null,
			tasks,
			parentBet: null,
			retry: vi.fn(),
		}
		render(<ObjectTasksSection workspaceId="ws-1" workState={workState} />)
		const items = within(screen.getByRole('region', { name: 'Tasks' })).getAllByRole('listitem')
		expect(items.map((li) => li.lastElementChild?.textContent)).toEqual([
			'Done',
			'Working',
			'Waiting on you',
			'Stalled',
			'Not started',
		])
		expect(screen.queryByText('Idle')).toBeNull()
	})
})
