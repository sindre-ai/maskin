import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

// The live picture needs noVNC; these tests are about the line above it.
const viewers: { variant?: string; controlling?: boolean }[] = []
vi.mock('@/components/desktop/desktop-viewer', () => ({
	DesktopViewer: (props: {
		variant?: string
		controlling?: boolean
		onControllingChange?: (v: boolean) => void
	}) => {
		viewers.push({ variant: props.variant, controlling: props.controlling })
		return (
			<button type="button" onClick={() => props.onControllingChange?.(!props.controlling)}>
				{`viewer ${props.variant} ${props.controlling ? 'controlled' : 'watching'}`}
			</button>
		)
	},
}))

import { ExpandableDesktop } from '@/components/desktop/expandable-desktop'

const renderDesktop = (props: { controlLine?: boolean; actions?: React.ReactNode } = {}) =>
	render(
		<ExpandableDesktop
			workspaceId="ws-1"
			agentId="agent-1"
			agentName="Prospector"
			from="chat_computers_pane"
			{...props}
		/>,
	)

describe('ExpandableDesktop control line', () => {
	it('shows no line unless asked for', () => {
		renderDesktop()
		expect(screen.queryByText('Prospector has control.')).not.toBeInTheDocument()
	})

	it('says the agent has control and offers Take control', () => {
		renderDesktop({ controlLine: true })
		expect(screen.getByText('Prospector has control.')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Take control' })).toBeInTheDocument()
	})

	// The popup is modal: while it is open, everything behind it (the line and the inline
	// buttons) is hidden from assistive tech and cannot be clicked. So the way back from the
	// popup is its own Close button, and the line's Hand back is for control held inline.
	it('takes control by opening the computer', async () => {
		const user = userEvent.setup()
		renderDesktop({ controlLine: true })

		await user.click(screen.getByRole('button', { name: 'Take control' }))
		expect(screen.getByText('You have control.')).toBeInTheDocument()
		expect(screen.getByText("Prospector's computer is open in a popup.")).toBeInTheDocument()
	})

	it('hands the computer back when the popup is closed', async () => {
		const user = userEvent.setup()
		renderDesktop({ controlLine: true })

		await user.click(screen.getByRole('button', { name: 'Take control' }))
		await user.click(screen.getByRole('button', { name: 'Close popup' }))
		expect(screen.getByText('Prospector has control.')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Take control' })).toBeInTheDocument()
	})

	it('hands back with the line when control is held inline', async () => {
		const user = userEvent.setup()
		renderDesktop({ controlLine: true })

		// The inline picture can flip control without the popup.
		await user.click(screen.getByRole('button', { name: 'viewer preview watching' }))
		expect(screen.getByText('You have control.')).toBeInTheDocument()

		await user.click(screen.getByRole('button', { name: 'Hand back' }))
		expect(screen.getByText('Prospector has control.')).toBeInTheDocument()
	})

	it('says it is waiting for the person, with Done in place of the switch', () => {
		renderDesktop({ controlLine: true, actions: <button type="button">Done</button> })

		expect(screen.getByText('Waiting for you. Prospector has paused.')).toBeInTheDocument()
		expect(screen.getAllByRole('button', { name: 'Done' })).toHaveLength(1)
		expect(screen.queryByRole('button', { name: 'Take control' })).not.toBeInTheDocument()
	})
})
