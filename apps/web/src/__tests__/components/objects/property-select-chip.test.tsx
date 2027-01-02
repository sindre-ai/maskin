import { OwnerSelect, StatusSelect } from '@/components/objects/property-selects'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createWorkspaceWrapper } from '../../setup'

const members = [{ actorId: 'a-1', role: 'member', joinedAt: null, name: 'Alice', type: 'human' }]

describe('Status and Owner chips on the meta row', () => {
	it('read at the 11.5px meta size and opt out of the touch font floor', () => {
		render(
			<>
				<StatusSelect
					current="active"
					options={['active', 'done']}
					onChange={vi.fn()}
					variant="chip"
				/>
				<OwnerSelect members={members} currentOwnerId="a-1" onChange={vi.fn()} variant="chip" />
			</>,
			{ wrapper: createWorkspaceWrapper({ role: 'member' }) },
		)
		for (const trigger of screen.getAllByRole('combobox')) {
			expect(trigger.className).toContain('text-[11.5px]')
			expect(trigger).toHaveAttribute('data-keep-font-size')
		}
	})

	it('leaves the plain form trigger on the floor', () => {
		render(<StatusSelect current="active" options={['active', 'done']} onChange={vi.fn()} />, {
			wrapper: createWorkspaceWrapper({ role: 'member' }),
		})
		expect(screen.getByRole('combobox')).not.toHaveAttribute('data-keep-font-size')
	})
})
