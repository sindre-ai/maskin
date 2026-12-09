import { Composer } from '@/components/chat/chat'
import { EMPTY_CHAT_SELECTION } from '@/lib/chat-selection'
import { EXPAND_MIN_CHARS } from '@/lib/composer-expand'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkspaceWrapper } from '../../setup'

const tracked = vi.hoisted(() => ({ opened: vi.fn(), sent: vi.fn() }))

vi.mock('@/hooks/use-files', () => ({ useUploadFile: () => vi.fn() }))
vi.mock('@/lib/file-utils', () => ({ readFileAsBase64: async () => 'AAAA' }))
vi.mock('@/lib/analytics', () => ({
	deriveEntryAgentRole: () => 'coach',
	trackSpecialistSummonedManually: () => {},
	trackChatMentionInserted: () => {},
	trackComposerExpanded: tracked.opened,
	trackComposerExpandedSend: tracked.sent,
}))

const EXPAND = { name: 'Expand to full screen' }

function composer(
	props: {
		onSend?: (content: string) => Promise<void>
		expandable?: boolean
		draftKey?: string
	} = {},
) {
	return (
		<Composer
			workspaceId="ws-test"
			onSend={props.onSend ?? vi.fn().mockResolvedValue(undefined)}
			disabled={false}
			pending={false}
			surface="sheet"
			placeholder="Message"
			selection={EMPTY_CHAT_SELECTION}
			onDispatchSelection={vi.fn()}
			onRemoveAgent={vi.fn()}
			onRemoveObject={vi.fn()}
			onRemoveNotification={vi.fn()}
			onRemoveFile={vi.fn()}
			draftKey={props.draftKey}
			longTextAsFile
			expandable={props.expandable === false ? undefined : { title: 'Message Sindre' }}
		/>
	)
}

function setText(value: string) {
	fireEvent.change(screen.getByRole('textbox'), { target: { value } })
}

function renderLong(props: Parameters<typeof composer>[0] = {}) {
	render(composer(props), { wrapper: createWorkspaceWrapper() })
	setText('word '.repeat(EXPAND_MIN_CHARS / 5))
}

describe('Composer full-screen view', () => {
	beforeEach(() => {
		sessionStorage.clear()
		tracked.opened.mockClear()
		tracked.sent.mockClear()
	})

	it('shows the expand control from 600 characters, not before', () => {
		render(composer(), { wrapper: createWorkspaceWrapper() })
		setText('x'.repeat(EXPAND_MIN_CHARS - 1))
		expect(screen.queryByRole('button', EXPAND)).toBeNull()
		setText('x'.repeat(EXPAND_MIN_CHARS))
		expect(screen.getByRole('button', EXPAND)).toBeInTheDocument()
	})

	it('has no control on a bar that is not expandable', () => {
		render(composer({ expandable: false }), { wrapper: createWorkspaceWrapper() })
		setText('x'.repeat(EXPAND_MIN_CHARS * 2))
		expect(screen.queryByRole('button', EXPAND)).toBeNull()
	})

	it('opens a dialog named for the other party, with the same box and the same text', async () => {
		renderLong()
		const box = screen.getByRole('textbox')
		const text = (box as HTMLTextAreaElement).value
		await userEvent.click(screen.getByRole('button', EXPAND))
		expect(screen.getByRole('dialog', { name: 'Message Sindre' })).toHaveAttribute(
			'aria-modal',
			'true',
		)
		// One editor: the very element the bar had, not a copy.
		expect(screen.getByRole('textbox')).toBe(box)
		expect(screen.getByRole('textbox')).toHaveValue(text)
		expect(screen.getByRole('textbox')).toHaveAccessibleName(
			'Message this conversation, full screen',
		)
	})

	it('keeps one draft: edits in the view are in the bar after closing, and in storage', async () => {
		renderLong({ draftKey: 'c1' })
		await userEvent.click(screen.getByRole('button', EXPAND))
		const box = screen.getByRole('textbox') as HTMLTextAreaElement
		fireEvent.change(box, { target: { value: `${box.value}tail` } })
		await userEvent.click(screen.getByRole('button', { name: 'Close' }))
		expect(screen.queryByRole('dialog')).toBeNull()
		expect((screen.getByRole('textbox') as HTMLTextAreaElement).value.endsWith('tail')).toBe(true)
		expect(sessionStorage.getItem('composer-draft:c1')?.endsWith('tail')).toBe(true)
	})

	it('closes with Esc and keeps the text', async () => {
		renderLong()
		const text = (screen.getByRole('textbox') as HTMLTextAreaElement).value
		await userEvent.click(screen.getByRole('button', EXPAND))
		// Focus moves into the view on the next frame; Esc is read from there.
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus())
		await userEvent.keyboard('{Escape}')
		expect(screen.queryByRole('dialog')).toBeNull()
		expect(screen.getByRole('textbox')).toHaveValue(text)
	})

	it('toggles with Ctrl Shift E', async () => {
		renderLong()
		screen.getByRole('textbox').focus()
		await userEvent.keyboard('{Control>}{Shift>}e{/Shift}{/Control}')
		expect(screen.getByRole('dialog')).toBeInTheDocument()
		// Focus moves into the view on the next frame; the second chord is read from there.
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus())
		await userEvent.keyboard('{Control>}{Shift>}e{/Shift}{/Control}')
		expect(screen.queryByRole('dialog')).toBeNull()
	})

	it('treats Enter as a new line in the view and Ctrl Enter as send', async () => {
		const onSend = vi.fn().mockResolvedValue(undefined)
		renderLong({ onSend })
		await userEvent.click(screen.getByRole('button', EXPAND))
		const box = screen.getByRole('textbox') as HTMLTextAreaElement
		// The view puts the caret at the start on the next frame; wait for that before moving it.
		await waitFor(() => expect(box).toHaveFocus())
		await waitFor(() => expect(box.selectionStart).toBe(0))
		box.setSelectionRange(box.value.length, box.value.length)
		await userEvent.keyboard('{Enter}')
		expect(onSend).not.toHaveBeenCalled()
		expect(box.value.endsWith('\n')).toBe(true)
		await userEvent.keyboard('{Control>}{Enter}{/Control}')
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
		expect(onSend.mock.calls[0][0]).toBe('word '.repeat(EXPAND_MIN_CHARS / 5).trim())
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
		expect(screen.getByRole('textbox')).toHaveValue('')
	})

	it('keeps the bar sending on Enter', async () => {
		const onSend = vi.fn().mockResolvedValue(undefined)
		renderLong({ onSend })
		screen.getByRole('textbox').focus()
		await userEvent.keyboard('{Enter}')
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
	})

	it('keeps the text and the view open when the send fails', async () => {
		const onSend = vi.fn().mockRejectedValue(new Error('Network down'))
		renderLong({ onSend })
		const text = (screen.getByRole('textbox') as HTMLTextAreaElement).value
		await userEvent.click(screen.getByRole('button', EXPAND))
		await userEvent.click(screen.getByRole('button', { name: 'Send message' }))
		const alert = await screen.findByRole('alert')
		expect(alert).toHaveTextContent('Network down — your message is preserved; try again.')
		expect(screen.getByRole('dialog')).toBeInTheDocument()
		expect(screen.getByRole('textbox')).toHaveValue(text)
		expect(tracked.sent).not.toHaveBeenCalled()
	})

	it('shows the over-cap line only inside the view', async () => {
		render(composer(), { wrapper: createWorkspaceWrapper() })
		setText('x'.repeat(8001))
		expect(screen.queryByText(/Over 8,000 characters/)).toBeNull()
		await userEvent.click(screen.getByRole('button', EXPAND))
		expect(
			screen.getByText('Over 8,000 characters. The full message will be attached as a file.'),
		).toBeInTheDocument()
	})

	it('sends the two usage events with the length and nothing else', async () => {
		renderLong()
		await userEvent.click(screen.getByRole('button', EXPAND))
		expect(tracked.opened).toHaveBeenCalledWith({ char_count: EXPAND_MIN_CHARS })
		await userEvent.click(screen.getByRole('button', { name: 'Send message' }))
		await waitFor(() => expect(tracked.sent).toHaveBeenCalledTimes(1))
		// The send trims the trailing space.
		expect(tracked.sent).toHaveBeenCalledWith({ char_count: EXPAND_MIN_CHARS - 1 })
	})

	it('does not send the expanded event for a send from the bar', async () => {
		renderLong()
		await userEvent.click(screen.getByRole('button', { name: 'Send message' }))
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''))
		expect(tracked.sent).not.toHaveBeenCalled()
	})
})
