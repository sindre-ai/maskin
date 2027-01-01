import { AnsweredQuestionRow, answeredTime } from '@/components/chat/answered-question-row'
import type { MessageQuestion } from '@/lib/api'
import type { QuestionAnswer } from '@/lib/question-answers'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

vi.mock('@/hooks/use-actors', () => ({
	useActor: (id: string) => ({ data: id === 'sigrid' ? { id, name: 'Sigrid' } : undefined }),
}))
vi.mock('@/lib/auth', () => ({ getStoredActor: () => ({ id: 'me', name: 'Me', type: 'human' }) }))

const QUESTION: MessageQuestion = {
	session_id: '11111111-1111-1111-1111-111111111111',
	questions: [
		{
			question: 'Which date should the launch use?',
			header: 'Date',
			multi_select: false,
			options: [{ label: 'Monday' }, { label: 'Friday' }],
		},
	],
}

const at = new Date().toISOString()

function answer(overrides: Partial<QuestionAnswer> = {}): QuestionAnswer {
	return {
		picks: [{ header: 'Date', selected: ['Friday'] }],
		text: null,
		actorName: null,
		actorId: 'me',
		createdAt: at,
		...overrides,
	}
}

const renderRow = (a: QuestionAnswer) =>
	render(<AnsweredQuestionRow question={QUESTION} answer={a} />, { wrapper: TestWrapper })

describe('AnsweredQuestionRow recommended option', () => {
	const recommended: MessageQuestion = {
		...QUESTION,
		questions: [
			{
				...QUESTION.questions[0],
				options: [{ label: 'Monday (Recommended)' }, { label: 'Friday' }],
			},
		],
	}

	it('names the pick without the advice in the summary, and shows the tag in the opened detail', () => {
		render(
			<AnsweredQuestionRow
				question={recommended}
				answer={answer({ picks: [{ header: 'Date', selected: ['Monday (Recommended)'] }] })}
			/>,
			{ wrapper: TestWrapper },
		)
		const row = screen.getByRole('button', {
			name: 'Answered: Which date should the launch use?, Monday',
		})
		expect(row).not.toHaveTextContent('Recommended')
		expect(screen.queryByTestId('recommended-tag')).not.toBeInTheDocument()

		fireEvent.click(row)
		expect(screen.getByTestId('recommended-tag')).toHaveTextContent('Recommended')
		// The pick is ticked even though the stored label carries the suffix.
		expect(screen.getByText('(your choice)')).toBeInTheDocument()
	})
})

describe('AnsweredQuestionRow', () => {
	it('is one row: the question, the chosen option and the time', () => {
		renderRow(answer())
		const row = screen.getByRole('button', {
			name: 'Answered: Which date should the launch use?, Friday',
		})
		expect(row).toHaveTextContent('Which date should the launch use?')
		expect(row).toHaveTextContent('Friday')
		expect(row).toHaveAttribute('aria-expanded', 'false')
	})

	it('opens to every option with the chosen one marked, then who answered', () => {
		renderRow(answer())
		fireEvent.click(screen.getByRole('button'))
		expect(screen.getByText('Monday')).toBeInTheDocument()
		expect(screen.getByText('(your choice)')).toBeInTheDocument()
		expect(screen.getByText(/^Answered by you at /)).toBeInTheDocument()
		fireEvent.click(screen.getByRole('button'))
		expect(screen.queryByText('Monday')).not.toBeInTheDocument()
	})

	it('names someone else who answered', () => {
		renderRow(answer({ actorId: 'sigrid' }))
		expect(screen.getByText(/Sigrid · /)).toBeInTheDocument()
	})

	it('shows a typed reply in quotes with nothing to open', () => {
		renderRow(answer({ picks: [], text: 'Tomorrow', actorName: 'Me' }))
		expect(screen.getByText('“Tomorrow”')).toBeInTheDocument()
		expect(screen.queryByRole('button')).not.toBeInTheDocument()
	})

	it('says Dismissed with no chip and nothing to open', () => {
		renderRow(answer({ picks: [{ header: 'Date', selected: ['Dismissed'] }] }))
		expect(screen.getByRole('img', { name: /^Question dismissed:/ })).toBeInTheDocument()
		expect(screen.queryByRole('button')).not.toBeInTheDocument()
	})
})

describe('answeredTime', () => {
	it('gives the clock time today and the date with it on another day', () => {
		const now = new Date('2026-12-02T15:00:00')
		expect(answeredTime('2026-12-02T14:03:00', now)).toMatch(/14[.:]03/)
		const other = answeredTime('2026-11-22T14:03:00', now)
		expect(other).toMatch(/22/)
		expect(other).toMatch(/14[.:]03/)
		expect(answeredTime(null, now)).toBeNull()
	})
	it('shows a card closed with no answer as a muted No longer needed row that still opens', () => {
		render(<AnsweredQuestionRow question={QUESTION} answer={null} />, { wrapper: TestWrapper })
		const row = screen.getByRole('button', {
			name: 'No longer needed: Which date should the launch use?',
		})
		expect(row).toHaveTextContent('No longer needed')
		fireEvent.click(row)
		expect(screen.getByText('Monday')).toBeInTheDocument()
		expect(screen.getByText('Friday')).toBeInTheDocument()
		expect(screen.queryByText('(your choice)')).not.toBeInTheDocument()
		expect(screen.getByText('The agent no longer needs an answer.')).toBeInTheDocument()
	})

	it('adds one quiet line after a refused tap, and none otherwise', () => {
		const { rerender } = render(
			<AnsweredQuestionRow question={QUESTION} answer={answer({ actorId: 'sigrid' })} refused />,
			{ wrapper: TestWrapper },
		)
		expect(screen.getByRole('status')).toHaveTextContent(
			"Sigrid already answered. Your pick wasn't sent.",
		)
		rerender(<AnsweredQuestionRow question={QUESTION} answer={answer()} refused />)
		expect(screen.getByRole('status')).toHaveTextContent('You already answered this.')
		rerender(<AnsweredQuestionRow question={QUESTION} answer={answer()} />)
		expect(screen.queryByRole('status')).not.toBeInTheDocument()
	})
})
