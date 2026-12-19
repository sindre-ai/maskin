import { render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { VoiceTranscriptView } from '@/components/chat/voice-transcript-view'

const lines = [
	{ id: 1, t: 0, speaker: 'You', text: 'Could you check the cancel flow?' },
	{ id: 2, t: 18, speaker: 'Developer', text: 'The fix is one generic rule.' },
	{ id: 3, t: 3604, speaker: 'Developer', text: 'Notes are above.' },
]

describe('VoiceTranscriptView', () => {
	it('shows one row per line with time, speaker and text', () => {
		render(
			<VoiceTranscriptView open onOpenChange={() => {}} lines={lines} durationSeconds={3604} />,
		)
		expect(screen.getByRole('dialog', { name: 'Transcript' })).toBeInTheDocument()
		// Two runs (You, then Developer's two lines) and the three lines inside them.
		expect(screen.getAllByRole('listitem')).toHaveLength(5)
		expect(screen.getByText('0:00')).toBeInTheDocument()
		expect(screen.getByText('0:18')).toBeInTheDocument()
		expect(screen.getByText('1:00:04', { selector: 'span.font-mono' })).toBeInTheDocument()
		expect(screen.getByText('You')).toBeInTheDocument()
		expect(screen.getByText('Developer')).toBeInTheDocument()
		expect(screen.getByText('The fix is one generic rule.')).toBeInTheDocument()
	})

	it('names the agent, how long the call was and the day in the subtitle', () => {
		render(
			<VoiceTranscriptView
				open
				onOpenChange={() => {}}
				lines={lines}
				durationSeconds={720}
				agentName="Developer"
				startedAt="2026-11-19T10:00:00Z"
			/>,
		)
		const subtitle = new Date('2026-11-19T10:00:00Z').toLocaleDateString(undefined, {
			month: 'short',
			day: 'numeric',
		})
		expect(screen.getByText(`Call with Developer · 12 min · ${subtitle}`)).toBeInTheDocument()
		expect(screen.queryByText(/Live meeting/)).toBeNull()
	})

	it('shows the speaker once above a run of lines from the same person', () => {
		render(<VoiceTranscriptView open onOpenChange={() => {}} lines={lines} />)
		expect(screen.getAllByText('Developer')).toHaveLength(1)
		expect(screen.getAllByText('You')).toHaveLength(1)
	})

	it('says plainly when no lines were saved', () => {
		render(<VoiceTranscriptView open onOpenChange={() => {}} lines={[]} />)
		expect(screen.getByText('No spoken lines were saved for this call.')).toBeInTheDocument()
	})

	it('renders nothing while closed', () => {
		render(<VoiceTranscriptView open={false} onOpenChange={() => {}} lines={lines} />)
		expect(screen.queryByRole('dialog')).toBeNull()
	})

	it("is full screen below 700px and a drawer above, not the sheet's 384px cap", () => {
		render(<VoiceTranscriptView open onOpenChange={() => {}} lines={lines} />)
		const cls = screen.getByRole('dialog', { name: 'Transcript' }).className
		expect(cls).toContain('w-full')
		expect(cls).toContain('sm:max-w-none')
		// 43.75rem is 700px; in rem it sorts after sm: in the stylesheet, which min-[700px] does not.
		expect(cls).toContain('min-[43.75rem]:max-w-md')
		expect(cls).not.toContain('sm:max-w-sm')
	})

	it('hands focus back to what opened it', async () => {
		const trigger = document.createElement('button')
		document.body.appendChild(trigger)
		const { rerender } = render(
			<VoiceTranscriptView
				open
				onOpenChange={() => {}}
				lines={lines}
				returnFocusTo={{ current: trigger }}
			/>,
		)
		rerender(
			<VoiceTranscriptView
				open={false}
				onOpenChange={() => {}}
				lines={lines}
				returnFocusTo={{ current: trigger }}
			/>,
		)
		await waitFor(() => expect(trigger).toHaveFocus())
		trigger.remove()
	})
})
