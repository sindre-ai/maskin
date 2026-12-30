import { ApiError } from '@/lib/api'
import type { MessageQuestion } from '@/lib/api'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

const sendMutate = vi.fn()
const inputMutate = vi.fn()
const trackAnswered = vi.fn()

vi.mock('@/lib/analytics', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/analytics')>()),
	trackQuestionAnswered: (p: { seconds_since_shown: number }) => trackAnswered(p),
}))

const answerMutate = vi.fn()
let answerState: { isError: boolean; error: Error | null } = { isError: false, error: null }
vi.mock('@/hooks/use-answer-question-card', () => ({
	useAnswerQuestionCard: () => ({ mutate: answerMutate, isPending: false, ...answerState }),
}))

vi.mock('@/hooks/use-conversation', () => ({
	useSendMessage: () => ({ mutate: sendMutate, isPending: false, isError: false }),
}))

vi.mock('@/hooks/use-sessions', () => ({
	useSendSessionInput: () => ({ mutate: inputMutate, isPending: false, isError: false }),
}))

import { QuestionOptions } from '@/components/chat/question-options'

const QUESTION: MessageQuestion = {
	session_id: '11111111-1111-1111-1111-111111111111',
	questions: [
		{
			question: 'How should I reach Spotify?',
			header: 'Spotify access',
			multi_select: false,
			options: [
				{ label: 'API token', description: 'You create a developer app' },
				{ label: 'No login' },
			],
		},
	],
}

function renderOptions(
	question: MessageQuestion = QUESTION,
	answered = false,
	threadRootId?: number,
) {
	return render(
		<QuestionOptions
			conversationId="conv-1"
			workspaceId="ws-1"
			questionMessageId={7}
			question={question}
			answered={answered}
			threadRootId={threadRootId}
		/>,
		{ wrapper: TestWrapper },
	)
}

const RECOMMENDED_QUESTION: MessageQuestion = {
	session_id: '11111111-1111-1111-1111-111111111111',
	questions: [
		{
			question: 'What next for the redirect?',
			header: 'Redirect',
			multi_select: false,
			options: [{ label: 'Add the domain (Recommended)' }, { label: 'Skip it' }],
		},
	],
}

describe('QuestionOptions', () => {
	it('shows a Recommended tag after the option, draws the label without the suffix, and sends the label as the card has it', async () => {
		answerMutate.mockClear()
		const user = userEvent.setup()
		renderOptions(RECOMMENDED_QUESTION)

		const option = screen.getByRole('button', { name: 'Add the domain (Recommended)' })
		expect(option).toHaveTextContent('Add the domain')
		expect(option).not.toHaveTextContent('(Recommended)')
		expect(screen.getAllByTestId('recommended-tag')).toHaveLength(1)
		expect(screen.getByTestId('recommended-tag')).toHaveTextContent('Recommended')
		expect(screen.getByRole('button', { name: 'Skip it' })).not.toHaveTextContent('Recommended')

		await user.click(option)
		await user.click(screen.getByRole('button', { name: 'Send answer' }))
		expect(answerMutate.mock.calls[0]?.[0]).toEqual({
			messageId: 7,
			answers: [{ header: 'Redirect', selected: ['Add the domain (Recommended)'] }],
		})
	})

	it("shows each option's reason inside its button, so the chat needs no text copy", () => {
		renderOptions()

		expect(screen.getByRole('button', { name: 'API token' })).toHaveAccessibleDescription(
			'You create a developer app',
		)
		expect(screen.getByText('You create a developer app')).toBeInTheDocument()
	})

	it('records question_answered with the seconds since the card was shown, for a sent pick only', async () => {
		trackAnswered.mockClear()
		vi.useFakeTimers({ shouldAdvanceTime: true })
		try {
			const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
			renderOptions()
			await user.click(screen.getByRole('button', { name: 'API token' }))
			expect(trackAnswered).not.toHaveBeenCalled()

			vi.advanceTimersByTime(7_000)
			await user.click(screen.getByRole('button', { name: 'Send answer' }))

			expect(trackAnswered).toHaveBeenCalledTimes(1)
			const seconds = trackAnswered.mock.calls[0]?.[0].seconds_since_shown
			expect(seconds).toBeGreaterThanOrEqual(7)
			expect(seconds).toBeLessThan(10)
		} finally {
			vi.useRealTimers()
		}
	})

	it('does not record question_answered for a dismiss or a typed reply', async () => {
		trackAnswered.mockClear()
		const user = userEvent.setup()
		renderOptions()
		await user.click(screen.getByRole('button', { name: 'Dismiss question' }))
		await user.click(screen.getByRole('button', { name: 'or type your reply' }))
		await user.type(screen.getByRole('textbox', { name: 'Your reply' }), 'Neither')
		await user.click(screen.getByRole('button', { name: 'Send' }))

		expect(trackAnswered).not.toHaveBeenCalled()
	})

	it('dismisses with a hidden answer, so the card goes away on every device', async () => {
		sendMutate.mockClear()
		const user = userEvent.setup()
		renderOptions()

		await user.click(screen.getByRole('button', { name: 'Dismiss question' }))

		expect(sendMutate).toHaveBeenCalledTimes(1)
		const payload = sendMutate.mock.calls[0]?.[0]
		expect(payload.metadata.hidden_from_chat).toBe(true)
		expect(payload.metadata.question_answer.question_message_id).toBe(7)
	})

	it('records every question of a card when dismissing, not just the first', async () => {
		sendMutate.mockClear()
		const user = userEvent.setup()
		renderOptions({
			...QUESTION,
			questions: [
				...QUESTION.questions,
				{
					question: 'Which city is the office in?',
					header: 'City',
					multi_select: false,
					options: [{ label: 'Oslo' }, { label: 'Bergen' }],
				},
			],
		})

		await user.click(screen.getByRole('button', { name: 'Dismiss question' }))

		expect(sendMutate.mock.calls[0]?.[0].metadata.question_answer.answers).toEqual([
			{ header: 'Spotify access', selected: ['Dismissed'] },
			{ header: 'City', selected: ['Dismissed'] },
		])
	})

	it('dismisses a helper question through the session, the way its answer goes', async () => {
		sendMutate.mockClear()
		inputMutate.mockClear()
		const user = userEvent.setup()
		renderOptions({ ...QUESTION, reply_to_session: true })

		await user.click(screen.getByRole('button', { name: 'Dismiss question' }))

		expect(sendMutate).not.toHaveBeenCalled()
		expect(inputMutate).toHaveBeenCalledTimes(1)
		const payload = inputMutate.mock.calls[0]?.[0]
		expect(payload.id).toBe(QUESTION.session_id)
		expect(payload.question_answer.question_message_id).toBe(7)
		expect(payload.question_answer.answers[0].selected).toEqual(['Dismissed'])
	})

	it('cannot send until every question has a pick', async () => {
		const user = userEvent.setup()
		renderOptions({
			...QUESTION,
			questions: [
				...QUESTION.questions,
				{
					question: 'Which city is the office in?',
					header: 'City',
					multi_select: false,
					options: [{ label: 'Oslo' }, { label: 'Bergen' }],
				},
			],
		})

		expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()
		await user.click(screen.getByRole('button', { name: 'API token' }))
		expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()
		await user.click(screen.getByRole('button', { name: 'Oslo' }))
		expect(screen.getByRole('button', { name: 'Send answer' })).toBeEnabled()
	})

	it('keeps two questions independent when they share a header', async () => {
		// Nothing makes headers unique — the schema validates each one on its own,
		// and the hook defaults an unheadered question to the literal 'Question',
		// so two unheadered questions always collide. Header-keyed state made one
		// click select both and let a single pick satisfy the whole set.
		answerMutate.mockClear()
		const user = userEvent.setup()
		renderOptions({
			...QUESTION,
			questions: [
				{
					question: 'Which environment?',
					header: 'Question',
					multi_select: false,
					options: [{ label: 'Staging' }, { label: 'Production' }],
				},
				{
					question: 'Which region?',
					header: 'Question',
					multi_select: false,
					options: [{ label: 'Oslo' }, { label: 'Helsinki' }],
				},
			],
		})

		await user.click(screen.getByRole('button', { name: 'Staging' }))
		// A collision would satisfy both questions off this one click.
		expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()
		expect(screen.getByRole('button', { name: 'Oslo' })).toHaveAttribute('aria-pressed', 'false')

		await user.click(screen.getByRole('button', { name: 'Oslo' }))
		await user.click(screen.getByRole('button', { name: 'Send answer' }))

		expect(answerMutate.mock.calls[0]?.[0].answers).toEqual([
			{ header: 'Question', selected: ['Staging'] },
			{ header: 'Question', selected: ['Oslo'] },
		])
	})

	it('replaces the pick on a single-select question', async () => {
		const user = userEvent.setup()
		renderOptions()

		await user.click(screen.getByRole('button', { name: 'API token' }))
		await user.click(screen.getByRole('button', { name: 'No login' }))

		expect(screen.getByRole('button', { name: 'API token' })).toHaveAttribute(
			'aria-pressed',
			'false',
		)
		expect(screen.getByRole('button', { name: 'No login' })).toHaveAttribute('aria-pressed', 'true')
	})

	it('accumulates picks on a multi-select question', async () => {
		const user = userEvent.setup()
		const [single] = QUESTION.questions
		if (!single) throw new Error('fixture is missing its question')
		renderOptions({ ...QUESTION, questions: [{ ...single, multi_select: true }] })

		await user.click(screen.getByRole('button', { name: 'API token' }))
		await user.click(screen.getByRole('button', { name: 'No login' }))

		expect(screen.getByRole('button', { name: 'API token' })).toHaveAttribute(
			'aria-pressed',
			'true',
		)
		expect(screen.getByRole('button', { name: 'No login' })).toHaveAttribute('aria-pressed', 'true')
	})

	it('renders nothing once the question has been answered', () => {
		renderOptions(QUESTION, true)
		expect(screen.queryByRole('button', { name: 'Send answer' })).not.toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'API token' })).not.toBeInTheDocument()
	})
	it('keeps the question and the pick as one answered row once answered', () => {
		render(
			<QuestionOptions
				conversationId="conv-1"
				workspaceId="ws-1"
				questionMessageId={7}
				question={QUESTION}
				answered
				answer={{
					picks: [{ header: QUESTION.questions[0].header, selected: ['API token'] }],
					text: null,
					actorName: 'Sebastian',
					createdAt: '2026-11-24T08:04:00Z',
				}}
			/>,
			{ wrapper: TestWrapper },
		)
		expect(screen.getByTestId('answered-question-row')).toHaveTextContent('API token')
		expect(screen.queryByRole('button', { name: 'Send answer' })).not.toBeInTheDocument()
	})

	describe('a question that carries a link', () => {
		const url = 'https://public-api.wordpress.com/oauth2/authorize?client_id=1&state=abc'
		const WITH_LINK: MessageQuestion = {
			...QUESTION,
			questions: [
				{
					...QUESTION.questions[0],
					question: `How should I proceed? To test: open this link and sign in, then tell me what you see: ${url}.`,
				},
			],
		}

		afterEach(() => {
			vi.restoreAllMocks()
		})

		it('draws the link as a real link before the question is answered', () => {
			renderOptions(WITH_LINK)

			const link = screen.getByRole('link', { name: url })
			expect(link).toHaveAttribute('href', url)
			expect(link).toHaveAttribute('target', '_blank')
			expect(link).toHaveAttribute('rel', 'noopener noreferrer')
			// The full stop that ends the sentence is not part of the link.
			expect(link.textContent).toBe(url)
		})

		it('never hides the link behind Show all', () => {
			// jsdom has no layout: say the text is taller than its box.
			vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(300)
			vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(120)
			renderOptions(WITH_LINK)

			expect(screen.getByRole('link', { name: url })).toBeVisible()
			expect(document.querySelector('[data-question-detail]')).toHaveAttribute('data-cut', 'false')
			expect(screen.queryByRole('button', { name: /Show all/ })).not.toBeInTheDocument()
		})

		it('keeps the link one tap away once the question is answered', async () => {
			const user = userEvent.setup()
			render(
				<QuestionOptions
					conversationId="conv-1"
					workspaceId="ws-1"
					questionMessageId={7}
					question={WITH_LINK}
					answered
					answer={{
						picks: [{ header: WITH_LINK.questions[0].header, selected: ['API token'] }],
						text: null,
						actorName: 'Sebastian',
						createdAt: '2026-12-02T21:19:00Z',
					}}
				/>,
				{ wrapper: TestWrapper },
			)

			await user.click(screen.getByRole('button', { name: /^Answered:/ }))

			const link = screen.getByRole('link', { name: url })
			expect(link).toHaveAttribute('href', url)
			expect(link).toHaveAttribute('target', '_blank')
			expect(link).toHaveAttribute('rel', 'noopener noreferrer')
			expect(screen.getAllByText('API token').length).toBeGreaterThan(0)

			await user.click(screen.getByRole('button', { name: /^Answered:/ }))
			expect(screen.queryByRole('link', { name: url })).not.toBeInTheDocument()
		})
	})

	it('turns "or type your reply" into a text box that sends a free-text answer', async () => {
		sendMutate.mockClear()
		const user = userEvent.setup()
		renderOptions()

		expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'or type your reply' }))
		await user.type(screen.getByRole('textbox', { name: 'Your reply' }), 'Neither, try Malt')
		await user.click(screen.getByRole('button', { name: 'Send' }))

		const payload = sendMutate.mock.calls[0]?.[0]
		expect(payload.content).toBe('Neither, try Malt')
		expect(payload.metadata.question_answer).toEqual({
			question_message_id: 7,
			answers: [{ header: 'Spotify access', selected: ['Neither, try Malt'] }],
		})
	})

	it('puts the cursor in the reply box, and Esc closes it and returns focus to the button', async () => {
		const user = userEvent.setup()
		renderOptions()

		await user.click(screen.getByRole('button', { name: 'or type your reply' }))
		const box = screen.getByRole('textbox', { name: 'Your reply' })
		expect(box).toHaveFocus()

		await user.keyboard('{Escape}')

		expect(screen.queryByRole('textbox', { name: 'Your reply' })).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'or type your reply' })).toHaveFocus()
	})

	it("sends a helper's answer to its session, not to the chat", async () => {
		sendMutate.mockClear()
		inputMutate.mockClear()
		const user = userEvent.setup()
		renderOptions({ ...QUESTION, reply_to_session: true })

		await user.click(screen.getByRole('button', { name: 'API token' }))
		await user.click(screen.getByRole('button', { name: 'Send answer' }))

		expect(sendMutate).not.toHaveBeenCalled()
		expect(inputMutate).toHaveBeenCalledTimes(1)
		const payload = inputMutate.mock.calls[0]?.[0]
		expect(payload.id).toBe(QUESTION.session_id)
		expect(payload.question_answer.question_message_id).toBe(7)
	})
	describe('a question that carries a draft', () => {
		const draft = 'Subject: Luma event\n\nHi Maya, thanks for hosting us next week.\nSee you there.'
		const WITH_DRAFT: MessageQuestion = {
			...QUESTION,
			questions: [{ ...QUESTION.questions[0], question: `Send this to Maya? ${draft}` }],
		}

		afterEach(() => {
			vi.restoreAllMocks()
		})

		it('shows the question as the headline and the draft below it with its line breaks', () => {
			renderOptions(WITH_DRAFT)

			expect(screen.getByText('Send this to Maya?')).toBeInTheDocument()
			const detail = document.querySelector('[data-question-detail]')
			expect(detail?.textContent).toBe(draft)
			expect(detail).toHaveClass('whitespace-pre-wrap')
			// Fits: no control.
			expect(screen.queryByRole('button', { name: /Show all/ })).not.toBeInTheDocument()
		})

		it('cuts a draft that does not fit and opens and closes it with Show all / Show less', async () => {
			// jsdom has no layout: say the text is taller than its box.
			vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(300)
			vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(120)
			const user = userEvent.setup()
			renderOptions(WITH_DRAFT)

			const detail = document.querySelector<HTMLElement>('[data-question-detail]')
			expect(detail).toHaveAttribute('data-cut', 'true')
			await user.click(screen.getByRole('button', { name: /Show all/ }))
			expect(detail).toHaveAttribute('data-cut', 'false')
			await user.click(screen.getByRole('button', { name: /Show less/ }))
			expect(detail).toHaveAttribute('data-cut', 'true')
		})
	})
})

describe('QuestionOptions answered by a pick', () => {
	it('saves the pick on the card and posts no message', async () => {
		sendMutate.mockClear()
		answerMutate.mockClear()
		trackAnswered.mockClear()
		const user = userEvent.setup()
		renderOptions()

		await user.click(screen.getByRole('button', { name: 'API token' }))
		await user.click(screen.getByRole('button', { name: 'Send answer' }))

		expect(sendMutate).not.toHaveBeenCalled()
		expect(answerMutate.mock.calls[0]?.[0]).toEqual({
			messageId: 7,
			answers: [{ header: 'Spotify access', selected: ['API token'] }],
		})
		expect(trackAnswered).toHaveBeenCalledTimes(1)
	})

	it('draws an answered question as one answered row', () => {
		render(
			<QuestionOptions
				conversationId="conv-1"
				workspaceId="ws-1"
				questionMessageId={7}
				question={QUESTION}
				answered
				answer={{
					picks: [{ header: 'Spotify access', selected: ['No login'] }],
					text: null,
					actorName: null,
					actorId: null,
					createdAt: '2026-12-02T14:03:00Z',
				}}
			/>,
			{ wrapper: TestWrapper },
		)
		expect(screen.getByTestId('answered-question-row')).toHaveTextContent('No login')
	})
	describe('when Send answer does not go through', () => {
		afterEach(() => {
			answerState = { isError: false, error: null }
			answerMutate.mockReset()
		})

		it('keeps the card and the pick on a real failure, with a warning line and Try again', async () => {
			answerState = { isError: true, error: new TypeError('Failed to fetch') }
			const user = userEvent.setup()
			renderOptions()
			await user.click(screen.getByRole('button', { name: 'API token' }))

			expect(screen.getByRole('alert')).toHaveTextContent("Couldn't send. Check your connection.")
			expect(screen.getByRole('alert')).toHaveClass('text-warning')
			expect(screen.getByRole('button', { name: 'API token' })).toHaveAttribute(
				'aria-pressed',
				'true',
			)
			expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
		})

		it('says the server failed, not the connection, on an error that is not a refusal of a closed card', () => {
			answerState = { isError: true, error: new ApiError(500, 'boom') }
			renderOptions()

			expect(screen.getByRole('alert')).toHaveTextContent("Couldn't send. Try again.")
		})

		it('turns into the no-longer-needed row, with a quiet note and no alert, when the card was closed', async () => {
			answerMutate.mockImplementation((_vars, options) => {
				options?.onError?.(new ApiError(409, 'The agent that asked has stopped'))
			})
			const user = userEvent.setup()
			renderOptions()
			await user.click(screen.getByRole('button', { name: 'API token' }))
			await user.click(screen.getByRole('button', { name: 'Send answer' }))

			expect(
				screen.getByRole('button', { name: 'No longer needed: How should I reach Spotify?' }),
			).toBeInTheDocument()
			expect(screen.getByRole('status')).toHaveTextContent(
				"No longer needed. Your pick wasn't sent.",
			)
			expect(screen.queryByRole('alert')).not.toBeInTheDocument()
			expect(screen.queryByRole('button', { name: 'Send answer' })).not.toBeInTheDocument()
		})
	})
})
