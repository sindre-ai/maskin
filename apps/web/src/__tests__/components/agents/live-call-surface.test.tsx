import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockMedia } = vi.hoisted(() => ({ mockMedia: vi.fn() }))
vi.mock('@/hooks/use-media-query', () => ({ useMediaQuery: () => mockMedia() }))

import {
	LiveCallComposerSlot,
	LiveCallSurface,
	LiveCapsule,
} from '@/components/agents/live-call-surface'
import { type VoiceCallView, publishVoiceCallView } from '@/lib/voice-call-view'

function makeView(overrides: Partial<VoiceCallView> = {}): VoiceCallView {
	return {
		agent: { id: 'a1', name: 'Developer', type: 'agent' },
		state: 'live-user-speaking',
		liveSince: Date.now() - 37_000,
		caption: null,
		captionsOn: true,
		speakerOn: true,
		minimized: false,
		toggleMute: vi.fn(),
		toggleSpeaker: vi.fn(),
		toggleCaptions: vi.fn(),
		setMinimized: vi.fn(),
		pullUp: vi.fn(),
		end: vi.fn(),
		...overrides,
	}
}

beforeEach(() => mockMedia.mockReturnValue(true))
afterEach(() => act(() => publishVoiceCallView(null)))

describe('LiveCallSurface — panel', () => {
	it('shows the agent picture, clock, captions placeholder and the controls', () => {
		render(<LiveCallSurface />)
		act(() => publishVoiceCallView(makeView()))
		const panel = screen.getByRole('complementary', { name: 'Call with Developer' })
		expect(panel).toHaveAttribute('data-voice-call-surface', 'panel')
		expect(panel.querySelector('.speaking-ring')).not.toBeNull()
		expect(screen.getByText('Captions appear here when Developer speaks.')).toBeInTheDocument()
		expect(screen.getByText('0:37')).toBeInTheDocument()
		for (const name of ['Mute', 'Speaker off', 'Hide captions', 'Search', 'End call']) {
			expect(screen.getByRole('button', { name })).toBeInTheDocument()
		}
		expect(screen.queryByRole('button', { name: 'Pull up' })).toBeNull()
	})

	it('has no orb, bars or Listening and Speaking words', () => {
		render(<LiveCallSurface />)
		for (const state of [
			'live-user-speaking',
			'live-agent-speaking',
			'live-agent-thinking',
		] as const) {
			act(() => publishVoiceCallView(makeView({ state })))
			const panel = screen.getByRole('complementary', { name: 'Call with Developer' })
			expect(panel.querySelector('.voice-bars')).toBeNull()
			expect(screen.queryByText(/Listening|Speaking|Working on it/)).toBeNull()
		}
	})

	it('breathes only while the agent speaks', () => {
		render(<LiveCallSurface />)
		act(() => publishVoiceCallView(makeView({ state: 'live-agent-speaking' })))
		const panel = screen.getByRole('complementary', { name: 'Call with Developer' })
		expect(panel.querySelector('.voice-level')).not.toBeNull()
		act(() => publishVoiceCallView(makeView({ state: 'live-user-speaking' })))
		expect(panel.querySelector('.voice-level')).toBeNull()
	})

	it('dims the picture and says Muted while the mic is off', () => {
		render(<LiveCallSurface />)
		act(() => publishVoiceCallView(makeView({ state: 'live-muted' })))
		const panel = screen.getByRole('complementary', { name: 'Call with Developer' })
		expect(screen.getByText('Muted')).toBeInTheDocument()
		expect(panel.querySelector('.speaking-ring')?.parentElement).toHaveClass('opacity-50')
		expect(screen.getByRole('button', { name: 'Unmute' })).toBeInTheDocument()
	})

	it.each([
		['connecting', 'Connecting'],
		['reconnecting', 'Reconnecting'],
	] as const)('says %s in the status line', (state, label) => {
		render(<LiveCallSurface />)
		act(() => publishVoiceCallView(makeView({ state })))
		expect(screen.getByText(label)).toBeInTheDocument()
	})

	it('shows the latest caption, and hides the box when captions are off', () => {
		render(<LiveCallSurface />)
		act(() => publishVoiceCallView(makeView({ caption: 'The fix is one generic rule.' })))
		expect(screen.getByText('The fix is one generic rule.')).toBeInTheDocument()
		act(() => publishVoiceCallView(makeView({ caption: 'Hidden', captionsOn: false })))
		expect(screen.queryByText('Hidden')).toBeNull()
	})

	it('wires every control to the call', async () => {
		const view = makeView()
		render(<LiveCallSurface />)
		act(() => publishVoiceCallView(view))
		await userEvent.click(screen.getByRole('button', { name: 'Mute' }))
		await userEvent.click(screen.getByRole('button', { name: 'Speaker off' }))
		await userEvent.click(screen.getByRole('button', { name: 'Hide captions' }))
		await userEvent.click(screen.getByRole('button', { name: 'Search' }))
		await userEvent.click(screen.getByRole('button', { name: 'End call' }))
		await userEvent.click(screen.getByRole('button', { name: 'Minimise call' }))
		expect(view.toggleMute).toHaveBeenCalled()
		expect(view.toggleSpeaker).toHaveBeenCalled()
		expect(view.toggleCaptions).toHaveBeenCalled()
		expect(view.pullUp).toHaveBeenCalled()
		expect(view.end).toHaveBeenCalled()
		expect(view.setMinimized).toHaveBeenCalledWith(true)
	})
})

describe('LiveCallSurface — bar', () => {
	it('is a bar, never also a panel, once minimised', () => {
		render(<LiveCallSurface />)
		act(() => publishVoiceCallView(makeView({ minimized: true })))
		expect(screen.getByRole('region', { name: 'Call with Developer' })).toHaveAttribute(
			'data-voice-call-surface',
			'bar',
		)
		expect(screen.queryByRole('complementary')).toBeNull()
		expect(screen.getByText('Live · Developer')).toBeInTheDocument()
	})

	it('expands on click and ends from the red button', async () => {
		const view = makeView({ minimized: true })
		render(<LiveCallSurface />)
		act(() => publishVoiceCallView(view))
		await userEvent.click(screen.getByRole('button', { name: 'Expand call' }))
		expect(view.setMinimized).toHaveBeenCalledWith(false)
		await userEvent.click(screen.getByRole('button', { name: 'End call' }))
		expect(view.end).toHaveBeenCalled()
	})

	it('sits in the thread above the composer when there is one', () => {
		render(
			<>
				<LiveCallComposerSlot />
				<LiveCallSurface />
			</>,
		)
		act(() => publishVoiceCallView(makeView({ minimized: true })))
		const bar = screen.getByRole('region', { name: 'Call with Developer' })
		expect(bar.parentElement?.parentElement).toBe(
			document.querySelector('div.empty\\:hidden') as HTMLElement,
		)
	})
})

describe('LiveCallSurface — narrow', () => {
	beforeEach(() => mockMedia.mockReturnValue(false))

	it('opens full screen with the same content, with or without a thread', () => {
		render(
			<>
				<LiveCallComposerSlot />
				<LiveCallSurface />
			</>,
		)
		act(() => publishVoiceCallView(makeView()))
		const call = screen.getByRole('region', { name: 'Call with Developer' })
		expect(call).toHaveAttribute('data-voice-call-surface', 'full')
		expect(call).toHaveClass('fixed', 'inset-0')
		expect(call.querySelector('.speaking-ring')).not.toBeNull()
		expect(screen.getByRole('button', { name: 'Search' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'End call' })).toBeInTheDocument()
		expect(screen.queryByRole('complementary')).toBeNull()
		expect(document.querySelector('div.empty\\:hidden')).toBeEmptyDOMElement()
	})

	it('minimises to the bar above the composer and expands back to full screen', async () => {
		const view = makeView()
		const setMinimized = vi.fn((minimized: boolean) =>
			act(() => publishVoiceCallView({ ...view, setMinimized, minimized })),
		)
		render(
			<>
				<LiveCallComposerSlot />
				<LiveCallSurface />
			</>,
		)
		act(() => publishVoiceCallView({ ...view, setMinimized }))
		await userEvent.click(screen.getByRole('button', { name: 'Minimise call' }))
		const bar = screen.getByRole('region', { name: 'Call with Developer' })
		expect(bar).toHaveAttribute('data-voice-call-surface', 'bar')
		expect(bar.parentElement?.parentElement).toBe(
			document.querySelector('div.empty\\:hidden') as HTMLElement,
		)
		await userEvent.click(screen.getByRole('button', { name: 'Expand call' }))
		expect(screen.getByRole('region', { name: 'Call with Developer' })).toHaveAttribute(
			'data-voice-call-surface',
			'full',
		)
	})
})

describe('LiveCapsule', () => {
	it('renders only during a call, with the running time', () => {
		render(<LiveCapsule />)
		expect(screen.queryByRole('timer')).toBeNull()
		act(() => publishVoiceCallView(makeView()))
		expect(screen.getByRole('timer')).toHaveTextContent('0:37')
	})

	it('is not a live region, and its label changes by the minute, not the second', () => {
		render(<LiveCapsule />)
		act(() => publishVoiceCallView(makeView({ liveSince: Date.now() - 125_000 })))
		const timer = screen.getByRole('timer', { name: 'Live call with Developer, 2 minutes' })
		expect(timer).toHaveAttribute('aria-live', 'off')
		expect(timer.querySelector('output, [aria-live="polite"]')).toBeNull()
		act(() => publishVoiceCallView(makeView({ liveSince: Date.now() - 5_000 })))
		expect(
			screen.getByRole('timer', { name: 'Live call with Developer, under a minute' }),
		).toBeInTheDocument()
	})
})

describe('LiveCallSurface — notices and focus', () => {
	it('explains a dropped connection and a muted mic beside the status line', () => {
		render(<LiveCallSurface />)
		act(() => publishVoiceCallView(makeView({ state: 'reconnecting' })))
		expect(screen.getByText(/retrying for 15s/)).toBeInTheDocument()
		act(() => publishVoiceCallView(makeView({ state: 'live-muted' })))
		expect(screen.getByText(/The agent still hears silence/)).toBeInTheDocument()
	})

	it('moves focus to the bar when the panel is minimised from its own button', async () => {
		const view = makeView()
		const setMinimized = vi.fn((minimized: boolean) =>
			act(() => publishVoiceCallView({ ...view, setMinimized, minimized })),
		)
		render(<LiveCallSurface />)
		act(() => publishVoiceCallView({ ...view, setMinimized }))
		await userEvent.click(screen.getByRole('button', { name: 'Minimise call' }))
		expect(screen.getByRole('button', { name: 'Expand call' })).toHaveFocus()
	})
})
