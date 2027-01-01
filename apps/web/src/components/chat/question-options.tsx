import { AnsweredQuestionRow } from '@/components/chat/answered-question-row'
import { LinkedText } from '@/components/chat/linked-text'
import { RecommendedTag } from '@/components/chat/recommended-tag'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useAnswerQuestionCard } from '@/hooks/use-answer-question-card'
import { useCanWrite } from '@/hooks/use-can-write'
import { useSendMessage } from '@/hooks/use-conversation'
import { useSendSessionInput } from '@/hooks/use-sessions'
import { trackQuestionAnswered } from '@/lib/analytics'
import type { MessageQuestion, MessageQuestionAnswer, MessageQuestionItem } from '@/lib/api'
import { cn } from '@/lib/cn'
import type { QuestionAnswer } from '@/lib/question-answers'
import { QUESTION_DETAIL_LINES, splitQuestionText } from '@/lib/question-text-split'
import { splitRecommended } from '@/lib/recommended-option'
import { Check, ChevronDown, TriangleAlert, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface QuestionOptionsProps {
	conversationId: string
	workspaceId: string
	/** `messages.id` of the message carrying the question. */
	questionMessageId: number
	question: MessageQuestion
	/** A later message in the thread already answered this one. */
	answered: boolean
	/** What was answered, who answered and when. Keeps the card as a one-line summary once `answered`. */
	answer?: QuestionAnswer
	/** The thread the question sits in. The answer goes there too, and shows in the main chat as the question does. */
	threadRootId?: number | null
	/** Sits at the right end of the action row, beside "Send answer". */
	trailingAction?: React.ReactNode
	/** For a card with a soft grey fill around it: option rows sit on the card colour with no border. */
	onSoftCard?: boolean
}

/**
 * The HTTP status of a failed request, or null when none came back (no connection). Read from the
 * error itself rather than with an instanceof check, so it holds wherever the error was made.
 */
function httpStatus(error: unknown): number | null {
	const status = (error as { status?: unknown } | null)?.status
	return typeof status === 'number' ? status : null
}

/**
 * Renders an agent's AskUserQuestion as selectable options under its message.
 *
 * The headless CLI can't render that tool itself, so a PreToolUse hook posts
 * the questions here instead (docker/agent-base/hooks/ask-user-question.sh).
 * Send answer saves the pick on the card and tells the waiting agent, with no
 * message posted. A typed reply or a dismissal is an ordinary chat message.
 *
 * Once answered the card becomes one answered row rather than disappearing:
 * the thread should still show what was asked and what was picked when
 * scrolled back through later.
 */
export function QuestionOptions({
	conversationId,
	workspaceId,
	questionMessageId,
	question,
	answered,
	answer,
	threadRootId,
	trailingAction,
	onSoftCard = false,
}: QuestionOptionsProps) {
	const { t } = useTranslation('chats')
	// question index -> chosen labels. Deliberately NOT keyed by header: nothing
	// makes headers unique (the schema validates each one independently, and the
	// hook defaults every unheadered question to the literal "Question"), so two
	// colliding headers would share one state entry — one click selecting both
	// questions, and `allAnswered` passing on a single pick. The header is still
	// what goes back out in the answer payload; it is just not an identity.
	const [picked, setPicked] = useState<Record<number, string[]>>({})
	// Ties each option's reason to its button, so the name stays the label and the reason is read as a description.
	const descriptionId = useId()
	// Free-text reply, for when none of the options fit.
	const [typing, setTyping] = useState(false)
	const [typed, setTyped] = useState('')
	// Opening the box moves the cursor into it; closing it with Esc hands focus back to the button that opened it.
	const typeButtonRef = useRef<HTMLButtonElement>(null)
	const typedRef = useRef<HTMLTextAreaElement>(null)
	const returnFocus = useRef(false)
	// When the card first came on screen, for question_answered.
	const shownAt = useRef(Date.now())
	const sendMessage = useSendMessage(conversationId, workspaceId)
	// A pick is saved on the card and the agent is told, with no message posted, and an answered
	// card is one row.
	const answerCard = useAnswerQuestionCard(conversationId, workspaceId)
	// A helper another agent started is not in this chat, so its answer goes to
	// the session itself, not to the chat's agents.
	const sendInput = useSendSessionInput(workspaceId)
	// An answer is a message to the agent, which a viewer cannot send.
	const canWrite = useCanWrite()
	const isPending = sendMessage.isPending || sendInput.isPending || answerCard.isPending
	const isError = sendMessage.isError || sendInput.isError || answerCard.isError
	// A tap on Send answer the server refused because the card was already closed (an answer came
	// first, or the agent that asked has stopped): not an error. Once the chat has been read again
	// the card turns into its closed row in place, with one line saying the pick was not sent.
	const [refused, setRefused] = useState(false)
	// A real failure (no connection, server error) keeps the card and the pick, with a warning
	// line. A refusal because the card is closed is not one.
	const failed = isError && !refused
	// The server answered (it has a status) or it did not: only the second is a connection problem.
	const offline = failed && httpStatus(answerCard.error) === null

	useEffect(() => {
		if (typing) {
			typedRef.current?.focus()
		} else if (returnFocus.current) {
			returnFocus.current = false
			typeButtonRef.current?.focus()
		}
	}, [typing])

	if (answered) {
		if (!answer) return null
		return <AnsweredQuestionRow question={question} answer={answer} refused={refused} />
	}
	// Refused, and the chat shows no answer for the card: it was closed with none.
	if (refused && !answerCard.isPending) {
		return <AnsweredQuestionRow question={question} answer={null} refused />
	}

	const toggle = (q: MessageQuestionItem, index: number, label: string) => {
		setPicked((prev) => {
			const current = prev[index] ?? []
			if (!q.multi_select) return { ...prev, [index]: [label] }
			return {
				...prev,
				[index]: current.includes(label) ? current.filter((l) => l !== label) : [...current, label],
			}
		})
	}

	const answers = question.questions
		.map((q, i) => ({ header: q.header, selected: picked[i] ?? [] }))
		.filter((a) => a.selected.length > 0)
	const allAnswered = answers.length === question.questions.length

	const sendAnswer = (content: string, questionAnswer: MessageQuestionAnswer) => {
		if (question.reply_to_session) {
			sendInput.mutate({
				id: question.session_id,
				content,
				question_answer: questionAnswer,
				conversationId,
			})
			return
		}
		sendMessage.mutate({
			content,
			metadata: { question_answer: questionAnswer },
			...(threadRootId ? { thread_root_id: threadRootId, also_in_channel: true } : {}),
		})
	}

	const submitTyped = () => {
		const text = typed.trim()
		if (!text || isPending) return
		// The answer metadata only pairs the reply to its question and caps each pick
		// at 200 characters; the message content carries the full text.
		sendAnswer(text, {
			question_message_id: questionMessageId,
			answers: [
				{ header: question.questions[0]?.header ?? 'Question', selected: [text.slice(0, 200)] },
			],
		})
	}

	// Closing the card without answering. It goes the way an answer does, so the waiting agent or
	// helper session hears that no answer is coming, and it records every question's header so
	// every device sees the card gone. In the chat it is hidden, like a card button's nudge.
	const dismiss = () => {
		if (isPending) return
		const content =
			'I dismissed this question. No answer needed, carry on with your best judgement.'
		const questionAnswer: MessageQuestionAnswer = {
			question_message_id: questionMessageId,
			answers: question.questions.map((q) => ({ header: q.header, selected: ['Dismissed'] })),
		}
		if (question.reply_to_session) {
			sendInput.mutate({
				id: question.session_id,
				content,
				question_answer: questionAnswer,
				conversationId,
			})
			return
		}
		sendMessage.mutate({
			content,
			metadata: { hidden_from_chat: true, question_answer: questionAnswer },
			...(threadRootId ? { thread_root_id: threadRootId, also_in_channel: true } : {}),
		})
	}

	const submit = () => {
		if (!allAnswered || isPending) return
		// Counted on the tap, not on delivery: the card can leave the chat the moment it is answered.
		// Only a pick sent with Send answer counts, the same answer the iPhone card counts. A typed
		// reply and a dismiss are not question_answered.
		trackQuestionAnswered({ seconds_since_shown: (Date.now() - shownAt.current) / 1000 })
		if (!question.reply_to_session) {
			answerCard.mutate(
				{ messageId: questionMessageId, answers },
				{
					onError: (error) => {
						if (httpStatus(error) === 409) setRefused(true)
					},
				},
			)
			return
		}
		// A helper is not in this chat, so its answer goes to its own session as text. The content is
		// what the helper reads, so it repeats the question alongside the pick: "API token" alone
		// would be ambiguous across two questions.
		const content = question.questions
			.map((q, i) => `**${q.header}** — ${q.question}\n${(picked[i] ?? []).join(', ')}`)
			.join('\n\n')
		sendAnswer(content, { question_message_id: questionMessageId, answers })
	}

	return (
		<div className="mt-2 flex flex-col gap-3">
			{question.questions.map((q, index) => {
				const chosen = picked[index] ?? []
				const text = splitQuestionText(q.question)
				return (
					// Index as key for the same reason the state is index-keyed: headers
					// are not unique, and the list is a fixed snapshot from one immutable
					// message that never reorders.
					// biome-ignore lint/suspicious/noArrayIndexKey: headers are not unique
					<fieldset key={index} className="flex flex-col gap-1.5 border-0 p-0">
						<legend className="eyebrow">{q.header}</legend>
						<p className="text-[13.5px] leading-[1.5] text-foreground break-words">
							<LinkedText text={text.lead} />
						</p>
						{text.detail ? <CutText text={text.detail} lines={QUESTION_DETAIL_LINES} /> : null}
						<ViewerTooltip className="block">
							{/* Options that come with a reason are full-width rows (label, then the reason),
							    so the card says everything the agent wrote; plain options stay chips. */}
							<ul
								className={cn(
									'flex list-none gap-1.5 p-0',
									q.options.some((o) => o.description) ? 'flex-col' : 'flex-wrap',
								)}
							>
								{q.options.map((option, optionIndex) => {
									const isChosen = chosen.includes(option.label)
									const shown = splitRecommended(option)
									const optionDescriptionId = `${descriptionId}-${index}-${optionIndex}`
									return (
										<li key={option.label}>
											<button
												type="button"
												aria-pressed={isChosen}
												aria-label={option.label}
												aria-describedby={option.description ? optionDescriptionId : undefined}
												disabled={!canWrite}
												onClick={() => toggle(q, index, option.label)}
												className={cn(
													'max-w-full rounded-[9px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors disabled:opacity-50',
													// No border on a soft card, so the ring is the only keyboard focus cue.
													onSoftCard
														? 'border-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
														: 'border',
													option.description ? 'flex w-full flex-col gap-0.5' : 'inline-flex',
													isChosen
														? 'border-primary bg-primary text-primary-foreground'
														: onSoftCard
															? 'bg-card text-foreground hover:bg-border'
															: 'border-border bg-card text-foreground hover:border-primary',
												)}
											>
												<span className="flex min-w-0 items-center gap-1.5 font-semibold">
													{isChosen ? <Check size={12} aria-hidden /> : null}
													<span className={option.description ? undefined : 'truncate'}>
														{shown.text}
													</span>
													{shown.recommended ? <RecommendedTag onFill={isChosen} /> : null}
												</span>
												{option.description ? (
													<span
														id={optionDescriptionId}
														className={cn(
															'text-[11.5px] leading-[1.45]',
															isChosen ? 'text-primary-foreground/80' : 'text-muted-foreground',
														)}
													>
														{option.description}
													</span>
												) : null}
											</button>
										</li>
									)
								})}
							</ul>
						</ViewerTooltip>
						{q.multi_select ? (
							<p className="text-[10.5px] text-muted-foreground">
								{t('questionOptions.pickAsManyAsApply')}
							</p>
						) : null}
					</fieldset>
				)
			})}
			{failed ? (
				<p role="alert" className="flex items-center gap-1.5 text-[11.5px] text-warning">
					<TriangleAlert size={12} aria-hidden className="shrink-0" />
					{offline
						? t('leftovers:mergechat.couldntSendOffline')
						: t('leftovers:mergechat.couldntSend')}
				</p>
			) : null}
			<div className="flex flex-wrap items-center gap-2">
				<ViewerTooltip className="inline-flex items-center gap-2">
					<Button
						type="button"
						size="sm"
						onClick={submit}
						disabled={!allAnswered || isPending || !canWrite}
					>
						{isPending
							? t('questionOptions.sending')
							: failed
								? t('chatList.tryAgain')
								: t('questionOptions.sendAnswer')}
					</Button>
					{/* Answering is optional — the agent is waiting on a turn, not blocked
					    on this widget, so typing a reply instead has to stay obviously
					    available rather than reading as a dead end. */}
					{typing ? null : (
						<Button
							ref={typeButtonRef}
							type="button"
							variant="ghost"
							size="sm"
							className="h-7 px-2 text-[11.5px] text-muted-foreground hover:text-foreground"
							onClick={() => setTyping(true)}
							disabled={!canWrite}
						>
							{t('questionOptions.orTypeYourReply')}
						</Button>
					)}
				</ViewerTooltip>
				<div className="ml-auto flex items-center gap-1">
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className="size-7 text-muted-foreground hover:text-foreground"
						aria-label={t('questionOptions.dismissQuestion')}
						onClick={dismiss}
						disabled={!canWrite || isPending}
					>
						<X size={14} aria-hidden />
					</Button>
					{/* Read-only (opens the thread), so it stays usable for viewers. */}
					{trailingAction}
				</div>
			</div>
			{typing ? (
				<div className="flex items-end gap-2">
					<Textarea
						ref={typedRef}
						value={typed}
						onChange={(e) => setTyped(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === 'Escape') {
								// Only close the box; the card or thread around it stays open.
								e.preventDefault()
								e.stopPropagation()
								returnFocus.current = true
								setTyping(false)
								return
							}
							if (e.key === 'Enter' && !e.shiftKey) {
								e.preventDefault()
								submitTyped()
							}
						}}
						placeholder={t('questionOptions.typeYourReply')}
						rows={1}
						aria-label={t('questionOptions.yourReply')}
						className="min-h-0 flex-1 resize-none"
					/>
					<Button
						type="button"
						size="sm"
						onClick={submitTyped}
						disabled={!typed.trim() || isPending}
					>
						{t('questionOptions.send')}
					</Button>
				</div>
			) : null}
		</div>
	)
}

/**
 * Running text cut after `lines` lines, with Show all / Show less when there is more. Text that
 * fits shows in full with no button. The cut is the browser's own clamp, and whether it cut
 * anything is read from the laid-out text, so no character count stands in for the layout.
 */
export function CutText({
	text,
	lines,
	className,
}: {
	text: string
	lines: number
	/** Added to the text itself, e.g. to draw it in mono. */
	className?: string
}) {
	const { t } = useTranslation('chats')
	const [expanded, setExpanded] = useState(false)
	const [isCut, setIsCut] = useState(false)
	const ref = useRef<HTMLParagraphElement>(null)
	// A link must never sit behind Show all, so text carrying one is shown in full.
	const hasLink = /https?:\/\//.test(text)

	// Only measured while clamped, so once opened the button stays for Show less.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new text needs measuring again
	useLayoutEffect(() => {
		const el = ref.current
		if (expanded || hasLink || !el) return
		const measure = () => setIsCut(el.scrollHeight > el.clientHeight + 1)
		measure()
		if (typeof ResizeObserver === 'undefined') return
		const observer = new ResizeObserver(measure)
		observer.observe(el)
		return () => observer.disconnect()
	}, [expanded, hasLink, text])

	return (
		<div className="flex flex-col items-start">
			<p
				ref={ref}
				data-question-detail=""
				data-cut={!expanded && !hasLink}
				className={cn(
					'w-full whitespace-pre-wrap break-words text-[13px] leading-[1.5] text-foreground',
					className,
				)}
				style={
					expanded || hasLink
						? undefined
						: {
								display: '-webkit-box',
								WebkitBoxOrient: 'vertical',
								WebkitLineClamp: lines,
								overflow: 'hidden',
							}
				}
			>
				<LinkedText text={text} />
			</p>
			{isCut && !hasLink ? (
				<Button
					type="button"
					variant="link"
					size="sm"
					className="h-auto gap-1 px-0 py-1 text-xs"
					aria-expanded={expanded}
					onClick={() => setExpanded((open) => !open)}
				>
					{expanded ? t('questionOptions.showLess') : t('questionOptions.showAll')}
					<ChevronDown
						size={12}
						aria-hidden
						className={cn('transition-transform', expanded && 'rotate-180')}
					/>
				</Button>
			) : null}
		</div>
	)
}
