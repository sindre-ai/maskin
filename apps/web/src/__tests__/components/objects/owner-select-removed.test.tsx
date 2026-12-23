import { OwnerSelect } from '@/components/objects/property-selects'
import { render, screen } from '@testing-library/react'
import userEvent, { PointerEventsCheckLevel } from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { createWorkspaceWrapper } from '../../setup'

const members = [{ actorId: 'a-1', role: 'member', joinedAt: null, name: 'Alice', type: 'human' }]
const REMOVED_ID = '21afa210-0000-4000-8000-000000000000'

describe('OwnerSelect with an owner id that is not in the members list', () => {
	it.each(['default', 'chip', 'row'] as const)(
		'reads Owner removed with no id text in the %s look',
		(variant) => {
			render(
				<OwnerSelect
					members={members}
					currentOwnerId={REMOVED_ID}
					onChange={vi.fn()}
					variant={variant}
				/>,
				{ wrapper: createWorkspaceWrapper({ role: 'member' }) },
			)
			const trigger = screen.getByRole('combobox')
			expect(trigger).toHaveTextContent('Owner removed')
			expect(trigger.textContent).not.toMatch(/unknown/i)
			expect(trigger.textContent).not.toContain('21afa210')
		},
	)

	it('still opens the menu and lets a new owner replace the dead one', async () => {
		const onChange = vi.fn()
		const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never })
		render(<OwnerSelect members={members} currentOwnerId={REMOVED_ID} onChange={onChange} />, {
			wrapper: createWorkspaceWrapper({ role: 'member' }),
		})
		await user.click(screen.getByRole('combobox'))
		expect(await screen.findByText('Who drives this')).toBeInTheDocument()
		await user.click(await screen.findByRole('option', { name: /Alice/ }))
		expect(onChange).toHaveBeenCalledWith('a-1')
	})
})
