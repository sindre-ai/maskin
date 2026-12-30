import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { flagOn } = vi.hoisted(() => ({ flagOn: { value: true } }))
vi.mock('@/hooks/use-feature-flag', () => ({
	useFeatureFlag: (id: string) => id === 'item-lock' && flagOn.value,
}))

import { EditLockToggle } from '@/components/shared/edit-lock-toggle'
import { TestWrapper } from '../../setup'

beforeEach(() => {
	flagOn.value = true
})

function renderToggle(props: Partial<ComponentProps<typeof EditLockToggle>> = {}) {
	const onChange = vi.fn()
	render(
		<TestWrapper>
			<EditLockToggle
				itemLabel="agent"
				locked={false}
				pending={false}
				onChange={onChange}
				{...props}
			/>
		</TestWrapper>,
	)
	return onChange
}

describe('EditLockToggle', () => {
	it('draws nothing while the item-lock flag is off', () => {
		flagOn.value = false
		renderToggle()
		expect(screen.queryByRole('switch')).toBeNull()
	})

	it('shows the switch off for an unlocked item and saves on one tap', async () => {
		const onChange = renderToggle()
		const toggle = screen.getByRole('switch', { name: /lock this agent against agent changes/i })
		expect(toggle).toHaveAttribute('aria-checked', 'false')

		await userEvent.click(toggle)

		expect(onChange).toHaveBeenCalledWith(true)
	})

	it('shows the switch on for a locked item and turns it off on one tap', async () => {
		const onChange = renderToggle({ locked: true, itemLabel: 'trigger' })
		const toggle = screen.getByRole('switch', { name: /lock this trigger against agent changes/i })
		expect(toggle).toHaveAttribute('aria-checked', 'true')

		await userEvent.click(toggle)

		expect(onChange).toHaveBeenCalledWith(false)
	})

	it('is disabled while the save is in flight', () => {
		renderToggle({ pending: true })
		expect(screen.getByRole('switch')).toBeDisabled()
	})
})
